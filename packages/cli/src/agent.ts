import type {
  DesiredReleaseSpec,
  NodeHeartbeatPayload,
  NodeHeartbeatResponse,
  NodeRegisterPayload,
} from "@weft/shared";
import { reconcileDockerApp, stopDockerApp, type ReconcileTarget } from "./docker.js";
import { LeaseManager } from "./lease.js";
import {
  defaultLitestreamRunner,
  type LitestreamRunner,
  type RunningReplica,
} from "./litestream.js";
import {
  resolveTunnelDriver,
  type RunningTunnel,
  type TunnelDriver,
  type TunnelDriverName,
} from "./tunnel.js";

export interface WorkloadRunner {
  start(target: ReconcileTarget): Promise<void>;
  stop(appName: string): Promise<void>;
}

export const defaultDockerWorkloadRunner: WorkloadRunner = {
  start: reconcileDockerApp,
  stop: stopDockerApp,
};

export interface NodeAgentOptions {
  gatewayUrl: string;
  nodeName: string;
  priority: number;
  apps?: string[];
  token?: string;
  origin?: string;
  localPort?: number;
  tunnelToken?: string;
  tunnelDriver?: TunnelDriverName | TunnelDriver;
  tunnelCommand?: string;
  heartbeatIntervalMs?: number;
  leaseRenewIntervalMs?: number;
  enableDockerReconcile?: boolean;
  workloadRunner?: WorkloadRunner;
  litestreamRunner?: LitestreamRunner;
  fetchImpl?: typeof fetch;
  onFence?: (appName: string, reason: string) => void;
}

export interface RunningNodeAgent {
  origin: string;
  tick: () => Promise<void>;
  stop: () => Promise<void>;
}

export async function startNodeAgent(options: NodeAgentOptions): Promise<RunningNodeAgent> {
  const gatewayBase = options.gatewayUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
  const workloadRunner = options.workloadRunner ?? defaultDockerWorkloadRunner;
  const litestreamRunner = options.litestreamRunner ?? defaultLitestreamRunner;
  const shouldReconcile = Boolean(options.enableDockerReconcile || options.workloadRunner);

  const authHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
  };

  let tunnel: RunningTunnel | null = null;
  let resolvedOrigin = options.origin?.replace(/\/+$/, "") ?? "";

  const explicitDriver =
    typeof options.tunnelDriver === "string"
      ? resolveTunnelDriver(options.tunnelDriver)
      : options.tunnelDriver;

  if (explicitDriver) {
    tunnel = await explicitDriver.start({
      localPort: options.localPort,
      tunnelToken: options.tunnelToken,
      originUrl: options.origin,
      command: options.tunnelCommand,
    });
    resolvedOrigin = tunnel.origin;
  } else if (!resolvedOrigin) {
    if (!options.localPort) {
      throw new Error("Either --origin or --port must be provided");
    }
    console.log(`[weft-agent] starting cloudflared tunnel for 127.0.0.1:${options.localPort}...`);
    tunnel = await resolveTunnelDriver("cloudflared").start({
      localPort: options.localPort,
      tunnelToken: options.tunnelToken,
      originUrl: options.origin,
    });
    resolvedOrigin = tunnel.origin;
    console.log(`[weft-agent] tunnel active at ${resolvedOrigin}`);
  }

  const registerPayload: NodeRegisterPayload = {
    name: options.nodeName,
    origin: resolvedOrigin,
    priority: options.priority,
    apps: options.apps,
  };

  const regRes = await fetchImpl(`${gatewayBase}/_weft/nodes/register`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(registerPayload),
  });
  if (!regRes.ok) {
    tunnel?.stop();
    throw new Error(`Node registration failed (HTTP ${regRes.status}): ${await regRes.text()}`);
  }

  const leaseManager = new LeaseManager({
    gatewayUrl: gatewayBase,
    nodeName: options.nodeName,
    token: options.token,
    fetchImpl,
    renewIntervalMs: options.leaseRenewIntervalMs,
  });

  const appliedReleases: Record<string, string> = {};
  const runningReplicas = new Map<string, RunningReplica>();
  let reconciling = false;
  let stopped = false;

  const fenceApp = async (appName: string, reason: string) => {
    console.warn(`[weft-agent] fencing ${appName} (${reason})`);
    runningReplicas.get(appName)?.stop();
    runningReplicas.delete(appName);
    delete appliedReleases[appName];
    await workloadRunner.stop(appName);
    options.onFence?.(appName, reason);
  };

  const reconcileSingleApp = async (appName: string, desired: DesiredReleaseSpec) => {
    const isSingleWriter = desired.stateMode === "single-writer";

    if (isSingleWriter && !leaseManager.hasLease(appName)) {
      const lease = await leaseManager.tryAcquire(appName, desired.leaseTtlSec);
      if (!lease.acquired) {
        // Standby mode: ensure workload is not running locally
        if (appliedReleases[appName]) {
          await fenceApp(appName, `standby_held_by_${lease.holder ?? "unknown"}`);
        }
        return;
      }

      // Acquired leader lease: restore SQLite replica before starting workload
      if (desired.replication?.driver === "litestream") {
        const dbPath = desired.replication.db_path ?? `./data/${appName}.db`;
        await litestreamRunner.restore(dbPath, desired.replication.replica_url);
      }

      leaseManager.startRenewal(appName, desired.leaseTtlSec, lease.expiresAtMs, async (reason) => {
        await fenceApp(appName, reason);
      });
    }

    if (appliedReleases[appName] === desired.release) {
      return;
    }

    await sendHeartbeatRaw("syncing");
    await workloadRunner.start({
      appName,
      image: desired.image,
      port: desired.port,
      healthcheck: desired.healthcheck,
    });

    if (isSingleWriter && desired.replication?.driver === "litestream") {
      runningReplicas.get(appName)?.stop();
      const dbPath = desired.replication.db_path ?? `./data/${appName}.db`;
      runningReplicas.set(
        appName,
        litestreamRunner.startReplicate(dbPath, desired.replication.replica_url)
      );
    }

    appliedReleases[appName] = desired.release;
    await sendHeartbeatRaw("ready");
  };

  const sendHeartbeatRaw = async (
    status: NodeHeartbeatPayload["status"]
  ): Promise<NodeHeartbeatResponse | null> => {
    const hbPayload: NodeHeartbeatPayload = {
      name: options.nodeName,
      origin: resolvedOrigin,
      status,
      releaseByApp: { ...appliedReleases },
      apps: options.apps,
    };

    const res = await fetchImpl(`${gatewayBase}/_weft/nodes/heartbeat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(hbPayload),
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) {
      console.error(`[weft-agent] heartbeat failed: HTTP ${res.status}`);
      return null;
    }

    return (await res.json()) as NodeHeartbeatResponse;
  };

  const tick = async () => {
    if (stopped || reconciling) return;
    const body = await sendHeartbeatRaw("ready");
    if (!body || !shouldReconcile) return;

    reconciling = true;
    try {
      for (const [appName, desired] of Object.entries(body.desiredReleases)) {
        try {
          await reconcileSingleApp(appName, desired);
        } catch (err) {
          console.error(
            `[weft-agent] reconcile failed for ${appName}:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    } finally {
      reconciling = false;
    }
  };

  await tick();

  const timer = setInterval(() => {
    if (stopped || reconciling) return;
    void tick().catch((err) => {
      console.error("[weft-agent] heartbeat error:", err instanceof Error ? err.message : err);
    });
  }, heartbeatIntervalMs);

  return {
    origin: resolvedOrigin,
    tick,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      for (const replica of runningReplicas.values()) {
        replica.stop();
      }
      runningReplicas.clear();
      await leaseManager.stopAll();
      tunnel?.stop();
    },
  };
}
