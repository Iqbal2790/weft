import type { AppConfig, LeaseResult, NodeRecord, ReleaseRecord, StateStore } from "@weft/shared";

interface LeaseEntry {
  holder: string;
  expiresAtMs: number;
}

export class MemoryStateStore implements StateStore {
  private appsByName = new Map<string, AppConfig>();
  private appNameByHost = new Map<string, string>();
  private nodes = new Map<string, NodeRecord>();
  private leases = new Map<string, LeaseEntry>();
  private wakeLocks = new Map<string, number>();
  private releases = new Map<string, ReleaseRecord[]>();

  async getAppByHost(host: string): Promise<AppConfig | null> {
    const name = this.appNameByHost.get(host.toLowerCase());
    return name ? this.appsByName.get(name) ?? null : null;
  }

  async getAppByName(name: string): Promise<AppConfig | null> {
    return this.appsByName.get(name) ?? null;
  }

  async listApps(): Promise<AppConfig[]> {
    return Array.from(this.appsByName.values());
  }

  async upsertApp(app: AppConfig): Promise<void> {
    const existing = this.appsByName.get(app.name);
    if (existing && existing.host !== app.host.toLowerCase()) {
      this.appNameByHost.delete(existing.host);
    }
    const normalized: AppConfig = { ...app, host: app.host.toLowerCase() };
    this.appsByName.set(app.name, normalized);
    this.appNameByHost.set(normalized.host, app.name);
  }

  async getNode(name: string): Promise<NodeRecord | null> {
    return this.nodes.get(name) ?? null;
  }

  async listNodes(): Promise<NodeRecord[]> {
    return Array.from(this.nodes.values());
  }

  async upsertNode(node: NodeRecord): Promise<void> {
    this.nodes.set(node.name, { ...node });
  }

  async markNodeDegraded(nodeName: string, degradedUntilMs: number): Promise<void> {
    const existing = this.nodes.get(nodeName);
    if (!existing) return;
    this.nodes.set(nodeName, {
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
    const current = this.leases.get(appName);
    const expiresAtMs = nowMs + ttlSec * 1000;

    if (!current || current.expiresAtMs <= nowMs || current.holder === nodeName) {
      this.leases.set(appName, { holder: nodeName, expiresAtMs });
      return { acquired: true, holder: nodeName, expiresAtMs };
    }

    return {
      acquired: false,
      holder: current.holder,
      expiresAtMs: current.expiresAtMs,
    };
  }

  async releaseLease(appName: string, nodeName: string): Promise<boolean> {
    const current = this.leases.get(appName);
    if (!current || current.holder !== nodeName) return false;
    this.leases.delete(appName);
    return true;
  }

  async getLease(appName: string, nowMs: number = Date.now()): Promise<LeaseResult> {
    const current = this.leases.get(appName);
    if (!current || current.expiresAtMs <= nowMs) {
      return { acquired: false, holder: null, expiresAtMs: 0 };
    }
    return {
      acquired: true,
      holder: current.holder,
      expiresAtMs: current.expiresAtMs,
    };
  }

  async acquireWakeLock(nodeName: string, ttlMs: number, nowMs: number = Date.now()): Promise<boolean> {
    const existingUntil = this.wakeLocks.get(nodeName) ?? 0;
    if (existingUntil > nowMs) {
      return false;
    }
    this.wakeLocks.set(nodeName, nowMs + ttlMs);
    return true;
  }

  async releaseWakeLock(nodeName: string): Promise<void> {
    this.wakeLocks.delete(nodeName);
  }

  async appendRelease(record: Omit<ReleaseRecord, "revision">): Promise<ReleaseRecord> {
    const history = this.releases.get(record.appName) ?? [];
    const entry: ReleaseRecord = { ...record, revision: history.length + 1 };
    history.push(entry);
    this.releases.set(record.appName, history);
    return entry;
  }

  async listReleases(appName: string): Promise<ReleaseRecord[]> {
    return (this.releases.get(appName) ?? []).slice().reverse();
  }
}
