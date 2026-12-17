import type { AppConfig, LeaseResult, NodeRecord, ReleaseRecord, StateStore } from "@weft/shared";

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ keys: Array<{ name: string }> }>;
}

const APP_PREFIX = "app:";
const HOST_PREFIX = "host:";
const NODE_PREFIX = "node:";
const LEASE_PREFIX = "lease:";
const WAKE_PREFIX = "wake:";
const RELEASE_PREFIX = "releases:";

/**
 * Cloudflare KV-compatible StateStore adapter.
 * Note: KV is eventually consistent; for strict atomic single-writer leases in Phase 2,
 * pair with a Durable Object coordinator.
 */
export class KvStateStore implements StateStore {
  constructor(private readonly kv: KVNamespaceLike) {}

  async getAppByHost(host: string): Promise<AppConfig | null> {
    const appName = await this.kv.get(`${HOST_PREFIX}${host.toLowerCase()}`);
    if (!appName) return null;
    return this.getAppByName(appName);
  }

  async getAppByName(name: string): Promise<AppConfig | null> {
    const raw = await this.kv.get(`${APP_PREFIX}${name}`);
    return raw ? (JSON.parse(raw) as AppConfig) : null;
  }

  async listApps(): Promise<AppConfig[]> {
    const { keys } = await this.kv.list({ prefix: APP_PREFIX });
    const results = await Promise.all(keys.map((k) => this.kv.get(k.name)));
    return results.filter((v): v is string => v !== null).map((v) => JSON.parse(v) as AppConfig);
  }

  async upsertApp(app: AppConfig): Promise<void> {
    const normalized: AppConfig = { ...app, host: app.host.toLowerCase() };
    await Promise.all([
      this.kv.put(`${APP_PREFIX}${normalized.name}`, JSON.stringify(normalized)),
      this.kv.put(`${HOST_PREFIX}${normalized.host}`, normalized.name),
    ]);
  }

  async getNode(name: string): Promise<NodeRecord | null> {
    const raw = await this.kv.get(`${NODE_PREFIX}${name}`);
    return raw ? (JSON.parse(raw) as NodeRecord) : null;
  }

  async listNodes(): Promise<NodeRecord[]> {
    const { keys } = await this.kv.list({ prefix: NODE_PREFIX });
    const results = await Promise.all(keys.map((k) => this.kv.get(k.name)));
    return results.filter((v): v is string => v !== null).map((v) => JSON.parse(v) as NodeRecord);
  }

  async upsertNode(node: NodeRecord): Promise<void> {
    await this.kv.put(`${NODE_PREFIX}${node.name}`, JSON.stringify(node));
  }

  async markNodeDegraded(nodeName: string, degradedUntilMs: number): Promise<void> {
    const existing = await this.getNode(nodeName);
    if (!existing) return;
    await this.upsertNode({
      ...existing,
      status: "degraded",
      degradedUntilMs,
    });
  }

  async acquireLease(
    appName: string,
    nodeName: string,
    ttlSec: number,
    nowMs: number = Date.now()
  ): Promise<LeaseResult> {
    const current = await this.getLease(appName, nowMs);
    const expiresAtMs = nowMs + ttlSec * 1000;

    if (!current.acquired || current.holder === nodeName) {
      await this.kv.put(
        `${LEASE_PREFIX}${appName}`,
        JSON.stringify({ holder: nodeName, expiresAtMs }),
        { expirationTtl: Math.max(60, ttlSec) }
      );
      return { acquired: true, holder: nodeName, expiresAtMs };
    }

    return {
      acquired: false,
      holder: current.holder,
      expiresAtMs: current.expiresAtMs,
    };
  }

  async releaseLease(appName: string, nodeName: string): Promise<boolean> {
    const current = await this.getLease(appName);
    if (!current.acquired || current.holder !== nodeName) return false;
    await this.kv.delete(`${LEASE_PREFIX}${appName}`);
    return true;
  }

  async getLease(appName: string, nowMs: number = Date.now()): Promise<LeaseResult> {
    const raw = await this.kv.get(`${LEASE_PREFIX}${appName}`);
    if (!raw) return { acquired: false, holder: null, expiresAtMs: 0 };
    const parsed = JSON.parse(raw) as { holder: string; expiresAtMs: number };
    if (parsed.expiresAtMs <= nowMs) {
      return { acquired: false, holder: null, expiresAtMs: 0 };
    }
    return { acquired: true, holder: parsed.holder, expiresAtMs: parsed.expiresAtMs };
  }

  async acquireWakeLock(nodeName: string, ttlMs: number, nowMs: number = Date.now()): Promise<boolean> {
    const raw = await this.kv.get(`${WAKE_PREFIX}${nodeName}`);
    if (raw) {
      const until = Number(raw);
      if (until > nowMs) return false;
    }
    await this.kv.put(`${WAKE_PREFIX}${nodeName}`, String(nowMs + ttlMs), {
      expirationTtl: Math.max(60, Math.ceil(ttlMs / 1000)),
    });
    return true;
  }

  async releaseWakeLock(nodeName: string): Promise<void> {
    await this.kv.delete(`${WAKE_PREFIX}${nodeName}`);
  }

  async appendRelease(record: Omit<ReleaseRecord, "revision">): Promise<ReleaseRecord> {
    const raw = await this.kv.get(`${RELEASE_PREFIX}${record.appName}`);
    const history = raw ? (JSON.parse(raw) as ReleaseRecord[]) : [];
    const entry: ReleaseRecord = { ...record, revision: history.length + 1 };
    history.push(entry);
    await this.kv.put(`${RELEASE_PREFIX}${record.appName}`, JSON.stringify(history));
    return entry;
  }

  async listReleases(appName: string): Promise<ReleaseRecord[]> {
    const raw = await this.kv.get(`${RELEASE_PREFIX}${appName}`);
    const history = raw ? (JSON.parse(raw) as ReleaseRecord[]) : [];
    return history.slice().reverse();
  }
}
