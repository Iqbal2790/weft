import { Hono } from "hono";
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FAILOVER_STATUSES,
  DEFAULT_HEARTBEAT_TTL_MS,
  DEFAULT_LEASE_TTL_SEC,
  type AppConfig,
  type DeployPayload,
  type GatewayStatusResponse,
  type NodeHeartbeatPayload,
  type NodeHeartbeatResponse,
  type NodeRecord,
  type NodeRegisterPayload,
  type NodeStatus,
  type RollbackPayload,
  type StateStore,
} from "@weft/shared";
import { proxyToOrigin, triggerWakeAndWait } from "./proxy.js";
import { renderStatusHtml } from "./ui.js";

export interface GatewayOptions {
  store: StateStore;
  adminToken?: string;
  nodeToken?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  wakePollIntervalMs?: number;
}

function computeEffectiveStatus(
  node: NodeRecord | null,
  nowMs: number,
  heartbeatTtlMs: number
): NodeStatus {
  if (!node) return "offline";
  if (node.status === "sleeping") return "sleeping";
  if (node.lastHeartbeatMs === 0 || nowMs - node.lastHeartbeatMs > heartbeatTtlMs) {
    return node.wake ? "sleeping" : "offline";
  }
  if (node.degradedUntilMs > nowMs || node.status === "degraded") {
    return "degraded";
  }
  return "online";
}

function extractBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function createGatewayApp(options: GatewayOptions): Hono {
  const app = new Hono();
  const store = options.store;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? (() => Date.now());
  const wakePollIntervalMs = options.wakePollIntervalMs ?? 200;
  const rrCounters = new Map<string, number>();

  const requireControlAuth = (requiredToken?: string) => {
    return async (c: { req: { header: (name: string) => string | undefined }; json: (body: unknown, status?: number) => Response }, next: () => Promise<void>) => {
      if (!requiredToken) {
        await next();
        return;
      }
      const token = extractBearer(c.req.header("authorization"));
      if (token !== requiredToken) {
        return c.json({ error: "unauthorized" }, 401);
      }
      await next();
    };
  };

  const adminAuth = requireControlAuth(options.adminToken);
  const nodeAuth = requireControlAuth(options.nodeToken ?? options.adminToken);

  app.get("/_weft/health", (c) => c.json({ ok: true, serverTimeMs: now() }));

  app.post("/_weft/deploy", adminAuth as never, async (c) => {
    const payload = (await c.req.json()) as DeployPayload;
    if (!payload?.apps || !Array.isArray(payload.apps) || payload.apps.length === 0) {
      return c.json({ error: "apps array is required" }, 400);
    }

    const revisions: Record<string, number> = {};
    for (const appCfg of payload.apps) {
      await store.upsertApp(appCfg);
      const rev = await store.appendRelease({
        appName: appCfg.name,
        image: appCfg.deploy.image,
        release: appCfg.release ?? appCfg.deploy.image,
        deployedAtMs: now(),
      });
      revisions[appCfg.name] = rev.revision;
      for (const n of appCfg.routing.nodes) {
        const existing = await store.getNode(n.name);
        if (!existing) {
          await store.upsertNode({
            name: n.name,
            origin: n.origin ?? "",
            priority: n.priority,
            apps: [appCfg.name],
            status: n.wake ? "sleeping" : "offline",
            releaseByApp: {},
            lastHeartbeatMs: 0,
            degradedUntilMs: 0,
            wake: n.wake,
          });
        } else {
          const appsSet = new Set(existing.apps);
          appsSet.add(appCfg.name);
          await store.upsertNode({
            ...existing,
            priority: n.priority,
            origin: n.origin || existing.origin,
            wake: n.wake ?? existing.wake,
            apps: Array.from(appsSet),
          });
        }
      }
    }

    return c.json({ ok: true, deployed: payload.apps.map((a) => a.name), revisions });
  });

  app.get("/_weft/releases/:app", adminAuth as never, async (c) => {
    const appName = c.req.param("app");
    const appCfg = await store.getAppByName(appName);
    if (!appCfg) {
      return c.json({ error: `App "${appName}" not found` }, 404);
    }
    const releases = await store.listReleases(appName);
    return c.json({ appName, currentRelease: appCfg.release ?? appCfg.deploy.image, releases });
  });

  app.post("/_weft/rollback", adminAuth as never, async (c) => {
    const body = (await c.req.json()) as RollbackPayload;
    if (!body?.appName) {
      return c.json({ error: "appName is required" }, 400);
    }
    const appCfg = await store.getAppByName(body.appName);
    if (!appCfg) {
      return c.json({ error: `App "${body.appName}" not found` }, 404);
    }
    const history = await store.listReleases(body.appName);
    if (history.length < 2 && body.revision === undefined) {
      return c.json({ error: `No previous release available to roll back for "${body.appName}"` }, 400);
    }

    const target =
      body.revision !== undefined
        ? history.find((r) => r.revision === body.revision)
        : history[1];

    if (!target) {
      return c.json({ error: `Revision ${String(body.revision)} not found for "${body.appName}"` }, 404);
    }

    const updatedApp: AppConfig = {
      ...appCfg,
      release: target.release,
      deploy: { ...appCfg.deploy, image: target.image },
    };
    await store.upsertApp(updatedApp);
    const recorded = await store.appendRelease({
      appName: body.appName,
      image: target.image,
      release: target.release,
      deployedAtMs: now(),
      rollbackFrom: target.revision,
    });

    return c.json({ ok: true, rolledBackTo: target.revision, release: recorded });
  });

  app.post("/_weft/nodes/register", nodeAuth as never, async (c) => {
    const payload = (await c.req.json()) as NodeRegisterPayload;
    if (!payload?.name || !payload?.origin) {
      return c.json({ error: "name and origin are required" }, 400);
    }

    const existing = await store.getNode(payload.name);
    const apps = Array.from(new Set([...(existing?.apps ?? []), ...(payload.apps ?? [])]));
    const record: NodeRecord = {
      name: payload.name,
      origin: payload.origin.replace(/\/+$/, ""),
      priority: payload.priority ?? existing?.priority ?? 100,
      apps,
      status: "online",
      releaseByApp: existing?.releaseByApp ?? {},
      lastHeartbeatMs: now(),
      degradedUntilMs: 0,
      wake: payload.wake ?? existing?.wake,
    };
    await store.upsertNode(record);
    return c.json({ ok: true, node: record });
  });

  app.post("/_weft/nodes/heartbeat", nodeAuth as never, async (c) => {
    const payload = (await c.req.json()) as NodeHeartbeatPayload;
    if (!payload?.name) {
      return c.json({ error: "name is required" }, 400);
    }

    const existing = await store.getNode(payload.name);
    const currentMs = now();
    const mappedStatus: NodeStatus =
      payload.status === "ready"
        ? "online"
        : payload.status === "sleeping"
          ? "sleeping"
          : "degraded";

    const apps = Array.from(new Set([...(existing?.apps ?? []), ...(payload.apps ?? [])]));
    const record: NodeRecord = {
      name: payload.name,
      origin: (payload.origin ?? existing?.origin ?? "").replace(/\/+$/, ""),
      priority: existing?.priority ?? 100,
      apps,
      status: mappedStatus,
      releaseByApp: {
        ...(existing?.releaseByApp ?? {}),
        ...(payload.releaseByApp ?? {}),
      },
      lastHeartbeatMs: currentMs,
      degradedUntilMs: payload.status === "ready" ? 0 : existing?.degradedUntilMs ?? 0,
      wake: existing?.wake,
    };
    await store.upsertNode(record);

    const allApps = await store.listApps();
    const desiredReleases: NodeHeartbeatResponse["desiredReleases"] = {};
    for (const a of allApps) {
      const assigned = a.routing.nodes.some((n) => n.name === payload.name) || apps.includes(a.name);
      if (assigned) {
        desiredReleases[a.name] = {
          image: a.deploy.image,
          release: a.release ?? a.deploy.image,
          port: a.deploy.port,
          healthcheck: a.deploy.healthcheck,
          stateMode: a.state.mode,
          leaseTtlSec: a.state.lease_ttl_sec ?? DEFAULT_LEASE_TTL_SEC,
          replication: a.state.replication,
        };
      }
    }

    const response: NodeHeartbeatResponse = {
      ok: true,
      serverTimeMs: currentMs,
      desiredReleases,
    };
    return c.json(response);
  });

  app.post("/_weft/leases/acquire", nodeAuth as never, async (c) => {
    const body = (await c.req.json()) as { appName?: string; nodeName?: string; ttlSec?: number };
    if (!body?.appName || !body?.nodeName) {
      return c.json({ error: "appName and nodeName are required" }, 400);
    }
    const appCfg = await store.getAppByName(body.appName);
    const ttlSec = body.ttlSec ?? appCfg?.state.lease_ttl_sec ?? DEFAULT_LEASE_TTL_SEC;
    const result = await store.acquireLease(body.appName, body.nodeName, ttlSec, now());
    return c.json(result, result.acquired ? 200 : 409);
  });

  app.post("/_weft/leases/release", nodeAuth as never, async (c) => {
    const body = (await c.req.json()) as { appName?: string; nodeName?: string };
    if (!body?.appName || !body?.nodeName) {
      return c.json({ error: "appName and nodeName are required" }, 400);
    }
    const released = store.releaseLease
      ? await store.releaseLease(body.appName, body.nodeName)
      : false;
    return c.json({ ok: true, released });
  });

  app.post("/_weft/wake/:node", adminAuth as never, async (c) => {
    const nodeName = c.req.param("node");
    const node = await store.getNode(nodeName);
    if (!node?.wake) {
      return c.json({ error: `No wake driver configured for node "${nodeName}"` }, 404);
    }
    const result = await triggerWakeAndWait({
      nodeName,
      wake: node.wake,
      store,
      fetchImpl,
      now,
      heartbeatTtlMs: DEFAULT_HEARTBEAT_TTL_MS,
      pollIntervalMs: wakePollIntervalMs,
    });
    return c.json(result, result.woke ? 200 : 503);
  });

  const buildStatusPayload = async (): Promise<GatewayStatusResponse> => {
    const currentMs = now();
    const [apps, nodes] = await Promise.all([store.listApps(), store.listNodes()]);
    const nodeMap = new Map(nodes.map((n) => [n.name, n]));

    const statusApps: GatewayStatusResponse["apps"] = [];
    for (const a of apps) {
      const ttl = a.routing.heartbeat_ttl_ms ?? DEFAULT_HEARTBEAT_TTL_MS;
      const lease = a.state.mode === "single-writer" ? await store.getLease(a.name, currentMs) : null;
      statusApps.push({
        name: a.name,
        host: a.host,
        accessMode: a.access.mode,
        stateMode: a.state.mode,
        release: a.release ?? a.deploy.image,
        image: a.deploy.image,
        leaseHolder: lease?.acquired ? lease.holder : null,
        nodes: a.routing.nodes
          .slice()
          .sort((x, y) => x.priority - y.priority)
          .map((cfgNode) => {
            const rec = nodeMap.get(cfgNode.name) ?? null;
            return {
              name: cfgNode.name,
              origin: rec?.origin ?? cfgNode.origin ?? "",
              priority: cfgNode.priority,
              status: computeEffectiveStatus(rec, currentMs, ttl),
              lastHeartbeatMs: rec?.lastHeartbeatMs ?? 0,
              degradedUntilMs: rec?.degradedUntilMs ?? 0,
              release: rec?.releaseByApp[a.name],
              hasWake: Boolean(cfgNode.wake ?? rec?.wake),
            };
          }),
      });
    }

    return {
      serverTimeMs: currentMs,
      apps: statusApps,
    };
  };

  app.get("/_weft/status", adminAuth as never, async (c) => {
    return c.json(await buildStatusPayload());
  });

  app.get("/_weft/ui", adminAuth as never, async (c) => {
    const payload = await buildStatusPayload();
    return c.html(renderStatusHtml(payload));
  });

  // Data-plane reverse proxy & failover handler
  app.all("*", async (c) => {
    const rawHost = c.req.header("x-weft-host") ?? c.req.header("host") ?? "";
    const hostname = rawHost.split(":")[0].toLowerCase();
    if (!hostname) {
      return c.json({ error: "missing Host header" }, 400);
    }

    const appCfg: AppConfig | null = await store.getAppByHost(hostname);
    if (!appCfg) {
      return c.json({ error: `no weft app configured for host "${hostname}"` }, 404);
    }

    // Access control
    if (appCfg.access.mode === "private") {
      const expectedToken = appCfg.access.auth?.token;
      const providedToken = extractBearer(c.req.header("authorization"));
      if (!expectedToken || providedToken !== expectedToken) {
        return c.json({ error: "unauthorized" }, 401);
      }
    }

    const currentMs = now();
    const heartbeatTtlMs = appCfg.routing.heartbeat_ttl_ms ?? DEFAULT_HEARTBEAT_TTL_MS;
    const connectTimeoutMs = appCfg.routing.connect_timeout_ms ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const cooldownMs = appCfg.routing.cooldown_ms ?? DEFAULT_COOLDOWN_MS;
    const failoverStatuses = appCfg.routing.failover_statuses ?? DEFAULT_FAILOVER_STATUSES;

    const allNodeRecords = await store.listNodes();
    const recordMap = new Map(allNodeRecords.map((n) => [n.name, n]));

    // Build ordered candidate list
    let configuredNodes = appCfg.routing.nodes.slice().sort((a, b) => a.priority - b.priority);

    // Enforce single-writer lease fencing
    if (appCfg.state.mode === "single-writer") {
      const lease = await store.getLease(appCfg.name, currentMs);
      if (lease.acquired && lease.holder) {
        configuredNodes = configuredNodes.filter((n) => n.name === lease.holder);
      }
    }

    const onlineCandidates: Array<{ name: string; origin: string }> = [];
    const wakeCandidates: Array<{ name: string; wake: NonNullable<NodeRecord["wake"]> }> = [];

    for (const cfgNode of configuredNodes) {
      const rec = recordMap.get(cfgNode.name) ?? null;
      const effStatus = computeEffectiveStatus(rec, currentMs, heartbeatTtlMs);
      const origin = rec?.origin || cfgNode.origin || "";
      if (effStatus === "online" && origin) {
        onlineCandidates.push({ name: cfgNode.name, origin });
      } else {
        const wake = cfgNode.wake ?? rec?.wake;
        if (wake) {
          wakeCandidates.push({ name: cfgNode.name, wake });
        }
      }
    }

    // Apply round-robin rotation if configured
    if (appCfg.routing.strategy === "round-robin" && onlineCandidates.length > 1) {
      const idx = (rrCounters.get(appCfg.name) ?? 0) % onlineCandidates.length;
      rrCounters.set(appCfg.name, idx + 1);
      const rotated = [...onlineCandidates.slice(idx), ...onlineCandidates.slice(0, idx)];
      onlineCandidates.length = 0;
      onlineCandidates.push(...rotated);
    }

    // Buffer request body once if method can carry a body so failover retries succeed
    const method = c.req.method.toUpperCase();
    const bodyBytes =
      method !== "GET" && method !== "HEAD" ? await c.req.raw.arrayBuffer() : null;

    const errors: Array<{ node: string; reason: string }> = [];

    for (const candidate of onlineCandidates) {
      const attempt = await proxyToOrigin({
        request: c.req.raw,
        bodyBytes,
        origin: candidate.origin,
        nodeName: candidate.name,
        timeoutMs: connectTimeoutMs,
        failoverStatuses,
        fetchImpl,
      });

      if (attempt.ok && attempt.response) {
        return attempt.response;
      }

      errors.push({ node: candidate.name, reason: attempt.reason ?? "unknown" });
      await store.markNodeDegraded(candidate.name, now() + cooldownMs);
    }

    // All online nodes failed or none online -> attempt Wake-on-Demand
    for (const wakeTarget of wakeCandidates) {
      const wakeResult = await triggerWakeAndWait({
        nodeName: wakeTarget.name,
        wake: wakeTarget.wake,
        store,
        fetchImpl,
        now,
        heartbeatTtlMs,
        pollIntervalMs: wakePollIntervalMs,
      });

      if (wakeResult.woke && wakeResult.node?.origin) {
        const retry = await proxyToOrigin({
          request: c.req.raw,
          bodyBytes,
          origin: wakeResult.node.origin,
          nodeName: wakeTarget.name,
          timeoutMs: connectTimeoutMs,
          failoverStatuses,
          fetchImpl,
        });
        if (retry.ok && retry.response) {
          return retry.response;
        }
        errors.push({ node: wakeTarget.name, reason: retry.reason ?? "post_wake_proxy_failed" });
      } else {
        errors.push({ node: wakeTarget.name, reason: wakeResult.error ?? "wake_failed" });
      }
    }

    return c.json(
      {
        error: "service_unavailable",
        app: appCfg.name,
        attempts: errors,
      },
      503,
      { "retry-after": "5" }
    );
  });

  return app;
}
