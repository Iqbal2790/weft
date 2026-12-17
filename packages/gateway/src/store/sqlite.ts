import { DatabaseSync } from "node:sqlite";
import type { AppConfig, LeaseResult, NodeRecord, ReleaseRecord, StateStore } from "@weft/shared";

/**
 * Self-hosted SQLite StateStore using Node's built-in `node:sqlite` (zero native build deps).
 * Uses `BEGIN IMMEDIATE` transactions for strictly atomic leader leases and wake locks.
 */
export class SqliteStateStore implements StateStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS apps (
        name TEXT PRIMARY KEY,
        host TEXT NOT NULL UNIQUE,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS nodes (
        name TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS leases (
        app_name TEXT PRIMARY KEY,
        holder TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wake_locks (
        node_name TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS releases (
        app_name TEXT NOT NULL,
        revision INTEGER NOT NULL,
        image TEXT NOT NULL,
        release_tag TEXT NOT NULL,
        deployed_at_ms INTEGER NOT NULL,
        rollback_from INTEGER,
        PRIMARY KEY (app_name, revision)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async getAppByHost(host: string): Promise<AppConfig | null> {
    const row = this.db
      .prepare("SELECT json FROM apps WHERE host = ?")
      .get(host.toLowerCase()) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as AppConfig) : null;
  }

  async getAppByName(name: string): Promise<AppConfig | null> {
    const row = this.db
      .prepare("SELECT json FROM apps WHERE name = ?")
      .get(name) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as AppConfig) : null;
  }

  async listApps(): Promise<AppConfig[]> {
    const rows = this.db.prepare("SELECT json FROM apps").all() as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as AppConfig);
  }

  async upsertApp(app: AppConfig): Promise<void> {
    const normalized: AppConfig = { ...app, host: app.host.toLowerCase() };
    this.db
      .prepare(
        `INSERT INTO apps (name, host, json) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET host = excluded.host, json = excluded.json`
      )
      .run(normalized.name, normalized.host, JSON.stringify(normalized));
  }

  async getNode(name: string): Promise<NodeRecord | null> {
    const row = this.db
      .prepare("SELECT json FROM nodes WHERE name = ?")
      .get(name) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as NodeRecord) : null;
  }

  async listNodes(): Promise<NodeRecord[]> {
    const rows = this.db.prepare("SELECT json FROM nodes").all() as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as NodeRecord);
  }

  async upsertNode(node: NodeRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO nodes (name, json) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET json = excluded.json`
      )
      .run(node.name, JSON.stringify(node));
  }

  async markNodeDegraded(nodeName: string, degradedUntilMs: number): Promise<void> {
    this.runImmediate(() => {
      const row = this.db
        .prepare("SELECT json FROM nodes WHERE name = ?")
        .get(nodeName) as { json: string } | undefined;
      if (!row) return;
      const node = JSON.parse(row.json) as NodeRecord;
      const updated: NodeRecord = { ...node, status: "degraded", degradedUntilMs };
      this.db
        .prepare("UPDATE nodes SET json = ? WHERE name = ?")
        .run(JSON.stringify(updated), nodeName);
    });
  }

  async acquireLease(
    appName: string,
    nodeName: string,
    ttlSec: number,
    nowMs: number = Date.now()
  ): Promise<LeaseResult> {
    return this.runImmediate(() => {
      const current = this.db
        .prepare("SELECT holder, expires_at_ms FROM leases WHERE app_name = ?")
        .get(appName) as { holder: string; expires_at_ms: number } | undefined;

      const expiresAtMs = nowMs + ttlSec * 1000;
      if (!current || current.expires_at_ms <= nowMs || current.holder === nodeName) {
        this.db
          .prepare(
            `INSERT INTO leases (app_name, holder, expires_at_ms) VALUES (?, ?, ?)
             ON CONFLICT(app_name) DO UPDATE SET holder = excluded.holder, expires_at_ms = excluded.expires_at_ms`
          )
          .run(appName, nodeName, expiresAtMs);
        return { acquired: true, holder: nodeName, expiresAtMs };
      }

      return {
        acquired: false,
        holder: current.holder,
        expiresAtMs: current.expires_at_ms,
      };
    });
  }

  async releaseLease(appName: string, nodeName: string): Promise<boolean> {
    return this.runImmediate(() => {
      const res = this.db
        .prepare("DELETE FROM leases WHERE app_name = ? AND holder = ?")
        .run(appName, nodeName);
      return Number(res.changes) > 0;
    });
  }

  async getLease(appName: string, nowMs: number = Date.now()): Promise<LeaseResult> {
    const current = this.db
      .prepare("SELECT holder, expires_at_ms FROM leases WHERE app_name = ?")
      .get(appName) as { holder: string; expires_at_ms: number } | undefined;
    if (!current || current.expires_at_ms <= nowMs) {
      return { acquired: false, holder: null, expiresAtMs: 0 };
    }
    return {
      acquired: true,
      holder: current.holder,
      expiresAtMs: current.expires_at_ms,
    };
  }

  async acquireWakeLock(
    nodeName: string,
    ttlMs: number,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.runImmediate(() => {
      const current = this.db
        .prepare("SELECT expires_at_ms FROM wake_locks WHERE node_name = ?")
        .get(nodeName) as { expires_at_ms: number } | undefined;
      if (current && current.expires_at_ms > nowMs) {
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO wake_locks (node_name, expires_at_ms) VALUES (?, ?)
           ON CONFLICT(node_name) DO UPDATE SET expires_at_ms = excluded.expires_at_ms`
        )
        .run(nodeName, nowMs + ttlMs);
      return true;
    });
  }

  async releaseWakeLock(nodeName: string): Promise<void> {
    this.db.prepare("DELETE FROM wake_locks WHERE node_name = ?").run(nodeName);
  }

  async appendRelease(record: Omit<ReleaseRecord, "revision">): Promise<ReleaseRecord> {
    return this.runImmediate(() => {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(revision), 0) AS max_rev FROM releases WHERE app_name = ?")
        .get(record.appName) as { max_rev: number };
      const revision = Number(row.max_rev) + 1;
      this.db
        .prepare(
          `INSERT INTO releases (app_name, revision, image, release_tag, deployed_at_ms, rollback_from)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.appName,
          revision,
          record.image,
          record.release,
          record.deployedAtMs,
          record.rollbackFrom ?? null
        );
      return { ...record, revision };
    });
  }

  async listReleases(appName: string): Promise<ReleaseRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT revision, app_name, image, release_tag, deployed_at_ms, rollback_from
         FROM releases WHERE app_name = ? ORDER BY revision DESC`
      )
      .all(appName) as Array<{
      revision: number;
      app_name: string;
      image: string;
      release_tag: string;
      deployed_at_ms: number;
      rollback_from: number | null;
    }>;

    return rows.map((r) => ({
      revision: Number(r.revision),
      appName: r.app_name,
      image: r.image,
      release: r.release_tag,
      deployedAtMs: Number(r.deployed_at_ms),
      ...(r.rollback_from !== null ? { rollbackFrom: Number(r.rollback_from) } : {}),
    }));
  }
}
