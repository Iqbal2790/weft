import type { AppConfig, LeaseResult, NodeRecord, ReleaseRecord, StateStore } from "@weft/shared";

export interface DOStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
}

export interface DOStateLike {
  storage: DOStorageLike;
}

export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

type RpcRequest =
  | { op: "getAppByHost"; host: string }
  | { op: "getAppByName"; name: string }
  | { op: "listApps" }
  | { op: "upsertApp"; app: AppConfig }
  | { op: "getNode"; name: string }
  | { op: "listNodes" }
  | { op: "upsertNode"; node: NodeRecord }
  | { op: "markNodeDegraded"; nodeName: string; degradedUntilMs: number }
  | { op: "acquireLease"; appName: string; nodeName: string; ttlSec: number; nowMs: number }
  | { op: "releaseLease"; appName: string; nodeName: string }
  | { op: "getLease"; appName: string; nowMs: number }
  | { op: "acquireWakeLock"; nodeName: string; ttlMs: number; nowMs: number }
  | { op: "releaseWakeLock"; nodeName: string }
  | { op: "appendRelease"; record: Omit<ReleaseRecord, "revision"> }
  | { op: "listReleases"; appName: string };

const APP_PREFIX = "app:";
const HOST_PREFIX = "host:";
const NODE_PREFIX = "node:";
const LEASE_PREFIX = "lease:";
const WAKE_PREFIX = "wake:";
const RELEASE_PREFIX = "releases:";

/**
 * Single-threaded Cloudflare Durable Object providing strictly atomic
 * leader leases, wake locks, and persistent cluster metadata at the edge.
 */
export class WeftCoordinatorDO {
  constructor(private readonly state: DOStateLike) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const rpc = (await request.json()) as RpcRequest;
    const result = await this.handleRpc(rpc);
    return new Response(JSON.stringify({ result }), {
      headers: { "content-type": "application/json" },
    });
  }

  async handleRpc(rpc: RpcRequest): Promise<unknown> {
    const storage = this.state.storage;

    switch (rpc.op) {
      case "getAppByHost": {
        const appName = await storage.get<string>(`${HOST_PREFIX}${rpc.host.toLowerCase()}`);
        if (!appName) return null;
        return (await storage.get<AppConfig>(`${APP_PREFIX}${appName}`)) ?? null;
      }
      case "getAppByName":
        return (await storage.get<AppConfig>(`${APP_PREFIX}${rpc.name}`)) ?? null;
      case "listApps": {
        const map = await storage.list<AppConfig>({ prefix: APP_PREFIX });
        return Array.from(map.values());
      }
      case "upsertApp": {
        const existing = await storage.get<AppConfig>(`${APP_PREFIX}${rpc.app.name}`);
        const normalized: AppConfig = { ...rpc.app, host: rpc.app.host.toLowerCase() };
        if (existing && existing.host !== normalized.host) {
          await storage.delete(`${HOST_PREFIX}${existing.host}`);
        }
        await storage.put(`${APP_PREFIX}${normalized.name}`, normalized);
        await storage.put(`${HOST_PREFIX}${normalized.host}`, normalized.name);
        return true;
      }
      case "getNode":
        return (await storage.get<NodeRecord>(`${NODE_PREFIX}${rpc.name}`)) ?? null;
      case "listNodes": {
        const map = await storage.list<NodeRecord>({ prefix: NODE_PREFIX });
        return Array.from(map.values());
      }
      case "upsertNode":
        await storage.put(`${NODE_PREFIX}${rpc.node.name}`, { ...rpc.node });
        return true;
      case "markNodeDegraded": {
        const existing = await storage.get<NodeRecord>(`${NODE_PREFIX}${rpc.nodeName}`);
        if (!existing) return false;
        await storage.put(`${NODE_PREFIX}${rpc.nodeName}`, {
          ...existing,
          status: "degraded",
          degradedUntilMs: rpc.degradedUntilMs,
        });
        return true;
      }
      case "acquireLease": {
        const key = `${LEASE_PREFIX}${rpc.appName}`;
        const current = await storage.get<{ holder: string; expiresAtMs: number }>(key);
        const expiresAtMs = rpc.nowMs + rpc.ttlSec * 1000;
        if (!current || current.expiresAtMs <= rpc.nowMs || current.holder === rpc.nodeName) {
          await storage.put(key, { holder: rpc.nodeName, expiresAtMs });
          return { acquired: true, holder: rpc.nodeName, expiresAtMs } satisfies LeaseResult;
        }
        return {
          acquired: false,
          holder: current.holder,
          expiresAtMs: current.expiresAtMs,
        } satisfies LeaseResult;
      }
      case "releaseLease": {
        const key = `${LEASE_PREFIX}${rpc.appName}`;
        const current = await storage.get<{ holder: string; expiresAtMs: number }>(key);
        if (!current || current.holder !== rpc.nodeName) return false;
        await storage.delete(key);
        return true;
      }
      case "getLease": {
        const current = await storage.get<{ holder: string; expiresAtMs: number }>(
          `${LEASE_PREFIX}${rpc.appName}`
        );
        if (!current || current.expiresAtMs <= rpc.nowMs) {
          return { acquired: false, holder: null, expiresAtMs: 0 } satisfies LeaseResult;
        }
        return {
          acquired: true,
          holder: current.holder,
          expiresAtMs: current.expiresAtMs,
        } satisfies LeaseResult;
      }
      case "acquireWakeLock": {
        const key = `${WAKE_PREFIX}${rpc.nodeName}`;
        const existingUntil = (await storage.get<number>(key)) ?? 0;
        if (existingUntil > rpc.nowMs) return false;
        await storage.put(key, rpc.nowMs + rpc.ttlMs);
        return true;
      }
      case "releaseWakeLock":
        await storage.delete(`${WAKE_PREFIX}${rpc.nodeName}`);
        return true;
      case "appendRelease": {
        const key = `${RELEASE_PREFIX}${rpc.record.appName}`;
        const history = (await storage.get<ReleaseRecord[]>(key)) ?? [];
        const entry: ReleaseRecord = { ...rpc.record, revision: history.length + 1 };
        history.push(entry);
        await storage.put(key, history);
        return entry;
      }
      case "listReleases": {
        const history = (await storage.get<ReleaseRecord[]>(`${RELEASE_PREFIX}${rpc.appName}`)) ?? [];
        return history.slice().reverse();
      }
    }
  }
}

/**
 * StateStore client backed by a singleton WeftCoordinatorDO stub.
 */
export class DurableObjectStateStore implements StateStore {
  private readonly stub: DurableObjectStubLike;

  constructor(namespace: DurableObjectNamespaceLike, instanceName = "global") {
    this.stub = namespace.get(namespace.idFromName(instanceName));
  }

  private async call<T>(rpc: RpcRequest): Promise<T> {
    const res = await this.stub.fetch("https://weft-coordinator/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rpc),
    });
    if (!res.ok) {
      throw new Error(`DurableObjectStateStore RPC ${rpc.op} failed: HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { result: T };
    return payload.result;
  }

  getAppByHost(host: string): Promise<AppConfig | null> {
    return this.call({ op: "getAppByHost", host });
  }
  getAppByName(name: string): Promise<AppConfig | null> {
    return this.call({ op: "getAppByName", name });
  }
  listApps(): Promise<AppConfig[]> {
    return this.call({ op: "listApps" });
  }
  async upsertApp(app: AppConfig): Promise<void> {
    await this.call({ op: "upsertApp", app });
  }
  getNode(name: string): Promise<NodeRecord | null> {
    return this.call({ op: "getNode", name });
  }
  listNodes(): Promise<NodeRecord[]> {
    return this.call({ op: "listNodes" });
  }
  async upsertNode(node: NodeRecord): Promise<void> {
    await this.call({ op: "upsertNode", node });
  }
  async markNodeDegraded(nodeName: string, degradedUntilMs: number): Promise<void> {
    await this.call({ op: "markNodeDegraded", nodeName, degradedUntilMs });
  }
  acquireLease(
    appName: string,
    nodeName: string,
    ttlSec: number,
    nowMs: number = Date.now()
  ): Promise<LeaseResult> {
    return this.call({ op: "acquireLease", appName, nodeName, ttlSec, nowMs });
  }
  releaseLease(appName: string, nodeName: string): Promise<boolean> {
    return this.call({ op: "releaseLease", appName, nodeName });
  }
  getLease(appName: string, nowMs: number = Date.now()): Promise<LeaseResult> {
    return this.call({ op: "getLease", appName, nowMs });
  }
  acquireWakeLock(
    nodeName: string,
    ttlMs: number,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.call({ op: "acquireWakeLock", nodeName, ttlMs, nowMs });
  }
  async releaseWakeLock(nodeName: string): Promise<void> {
    await this.call({ op: "releaseWakeLock", nodeName });
  }
  appendRelease(record: Omit<ReleaseRecord, "revision">): Promise<ReleaseRecord> {
    return this.call({ op: "appendRelease", record });
  }
  listReleases(appName: string): Promise<ReleaseRecord[]> {
    return this.call({ op: "listReleases", appName });
  }
}
