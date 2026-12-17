import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createGatewayApp,
  DurableObjectStateStore,
  SqliteStateStore,
  WeftCoordinatorDO,
  type DOStorageLike,
  type DurableObjectNamespaceLike,
} from "@weft/gateway";
import {
  startNodeAgent,
  type LitestreamRunner,
  type WorkloadRunner,
} from "@weft/cli";

function createMockDONamespace(): DurableObjectNamespaceLike {
  const kv = new Map<string, unknown>();
  const storage: DOStorageLike = {
    async get<T>(key: string) {
      return kv.get(key) as T | undefined;
    },
    async put<T>(key: string, value: T) {
      kv.set(key, value);
    },
    async delete(key: string) {
      return kv.delete(key);
    },
    async list<T>(options?: { prefix?: string }) {
      const out = new Map<string, T>();
      for (const [k, v] of kv.entries()) {
        if (!options?.prefix || k.startsWith(options.prefix)) {
          out.set(k, v as T);
        }
      }
      return out;
    },
  };

  const coordinator = new WeftCoordinatorDO({ storage });
  return {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (input, init) => coordinator.fetch(new Request(input, init)),
    }),
  };
}

describe("weft Phase 2 — Atomic StateStores, Litestream & Single-Writer Fencing", () => {
  it("persists state and enforces atomic leases & wake locks in SqliteStateStore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "weft-sqlite-"));
    const dbPath = join(dir, "state.db");

    try {
      const store1 = new SqliteStateStore(dbPath);
      await store1.upsertApp({
        name: "vault",
        host: "vault.example.com",
        access: { mode: "private", auth: { type: "bearer", token: "sec" } },
        state: { mode: "single-writer", lease_ttl_sec: 10 },
        deploy: { type: "docker", image: "ghcr.io/org/vault:1", port: 4242 },
        routing: { strategy: "priority", nodes: [{ name: "n1", priority: 10 }] },
      });

      // Atomic lease acquire & conflict
      const l1 = await store1.acquireLease("vault", "n1", 10, 1_000);
      expect(l1.acquired).toBe(true);
      expect(l1.holder).toBe("n1");

      const l2 = await store1.acquireLease("vault", "n2", 10, 5_000);
      expect(l2.acquired).toBe(false);
      expect(l2.holder).toBe("n1");

      // After TTL expires, n2 can take over
      const l3 = await store1.acquireLease("vault", "n2", 10, 12_000);
      expect(l3.acquired).toBe(true);
      expect(l3.holder).toBe("n2");

      // Atomic wake lock deduplication
      expect(await store1.acquireWakeLock("vm-1", 5_000, 1_000)).toBe(true);
      expect(await store1.acquireWakeLock("vm-1", 5_000, 2_000)).toBe(false);
      await store1.releaseWakeLock("vm-1");
      expect(await store1.acquireWakeLock("vm-1", 5_000, 2_500)).toBe(true);

      store1.close();

      // Reopen DB from disk and verify persistence
      const store2 = new SqliteStateStore(dbPath);
      const loadedApp = await store2.getAppByHost("vault.example.com");
      expect(loadedApp?.name).toBe("vault");
      const currentLease = await store2.getLease("vault", 15_000);
      expect(currentLease.acquired).toBe(true);
      expect(currentLease.holder).toBe("n2");
      expect(await store2.releaseLease("vault", "n2")).toBe(true);
      expect((await store2.getLease("vault", 15_000)).acquired).toBe(false);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces atomic leases and wake locks through DurableObjectStateStore", async () => {
    const store = new DurableObjectStateStore(createMockDONamespace());

    await store.upsertApp({
      name: "mcp",
      host: "mcp.example.com",
      access: { mode: "public" },
      state: { mode: "single-writer", lease_ttl_sec: 15 },
      deploy: { type: "docker", image: "ghcr.io/org/mcp:1", port: 4242 },
      routing: { strategy: "priority", nodes: [{ name: "a", priority: 10 }] },
    });

    expect((await store.getAppByHost("mcp.example.com"))?.name).toBe("mcp");

    const first = await store.acquireLease("mcp", "a", 15, 1000);
    expect(first.acquired).toBe(true);

    const conflict = await store.acquireLease("mcp", "b", 15, 2000);
    expect(conflict.acquired).toBe(false);
    expect(conflict.holder).toBe("a");

    expect(await store.releaseLease("mcp", "a")).toBe(true);
    const promoted = await store.acquireLease("mcp", "b", 15, 2500);
    expect(promoted.acquired).toBe(true);
    expect(promoted.holder).toBe("b");

    expect(await store.acquireWakeLock("sleep-1", 5000, 1000)).toBe(true);
    expect(await store.acquireWakeLock("sleep-1", 5000, 3000)).toBe(false);
  });

  it("runs restore-on-promote, replicate-on-run, standby promotion, and fencing on lease loss", async () => {
    let clockMs = 10_000;
    const store = new SqliteStateStore(":memory:");
    const gw = createGatewayApp({ store, now: () => clockMs });

    await gw.request("http://gw/_weft/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apps: [
          {
            name: "sqlite-svc",
            host: "sqlite.example.com",
            access: { mode: "public" },
            state: {
              mode: "single-writer",
              lease_ttl_sec: 5,
              replication: {
                driver: "litestream",
                replica_url: "s3://bucket/sqlite-svc",
                db_path: "/data/app.db",
              },
            },
            deploy: { type: "docker", image: "ghcr.io/org/sqlite-svc:v1", port: 4242 },
            routing: {
              strategy: "priority",
              nodes: [
                { name: "node-a", priority: 10 },
                { name: "node-b", priority: 20 },
              ],
            },
          },
        ],
      }),
    });

    const events: string[] = [];
    const makeRunners = (label: string): { workload: WorkloadRunner; litestream: LitestreamRunner } => ({
      workload: {
        async start(target) {
          events.push(`${label}:start:${target.appName}:${target.image}`);
        },
        async stop(appName) {
          events.push(`${label}:stop:${appName}`);
        },
      },
      litestream: {
        async restore(dbPath, replicaUrl) {
          events.push(`${label}:restore:${dbPath}:${replicaUrl}`);
        },
        startReplicate(dbPath, replicaUrl) {
          events.push(`${label}:replicate-start:${dbPath}:${replicaUrl}`);
          return {
            stop: () => events.push(`${label}:replicate-stop:${dbPath}`),
          };
        },
      },
    });

    const gatewayFetch: typeof fetch = (input, init) => gw.fetch(new Request(input, init));
    const runnersA = makeRunners("node-a");
    const runnersB = makeRunners("node-b");
    const fenced: string[] = [];

    // 1. Node A starts -> acquires lease -> restores SQLite -> starts workload -> starts replicate
    const agentA = await startNodeAgent({
      gatewayUrl: "http://gw",
      nodeName: "node-a",
      priority: 10,
      origin: "http://127.0.0.1:19001",
      apps: ["sqlite-svc"],
      heartbeatIntervalMs: 60_000,
      leaseRenewIntervalMs: 40,
      workloadRunner: runnersA.workload,
      litestreamRunner: runnersA.litestream,
      fetchImpl: gatewayFetch,
      onFence: (appName, reason) => fenced.push(`node-a:${appName}:${reason}`),
    });

    // 2. Node B starts -> standby (lease held by node-a) -> must NOT restore or start workload
    const agentB = await startNodeAgent({
      gatewayUrl: "http://gw",
      nodeName: "node-b",
      priority: 20,
      origin: "http://127.0.0.1:19002",
      apps: ["sqlite-svc"],
      heartbeatIntervalMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      workloadRunner: runnersB.workload,
      litestreamRunner: runnersB.litestream,
      fetchImpl: gatewayFetch,
    });

    try {
      expect(events).toEqual([
        "node-a:restore:/data/app.db:s3://bucket/sqlite-svc",
        "node-a:start:sqlite-svc:ghcr.io/org/sqlite-svc:v1",
        "node-a:replicate-start:/data/app.db:s3://bucket/sqlite-svc",
      ]);

      // 3. Simulate lease expiration & takeover by node-b
      clockMs += 10_000;
      await agentB.tick();

      // Node B should now have restored, started workload, and started replicate
      expect(events).toContain("node-b:restore:/data/app.db:s3://bucket/sqlite-svc");
      expect(events).toContain("node-b:start:sqlite-svc:ghcr.io/org/sqlite-svc:v1");
      expect(events).toContain("node-b:replicate-start:/data/app.db:s3://bucket/sqlite-svc");

      // 4. Wait briefly for node-a's renewal tick -> receives 409 Conflict -> fences itself!
      await new Promise((r) => setTimeout(r, 120));
      expect(fenced.length).toBe(1);
      expect(fenced[0]).toContain("node-a:sqlite-svc:conflict_held_by_node-b");
      expect(events).toContain("node-a:replicate-stop:/data/app.db");
      expect(events).toContain("node-a:stop:sqlite-svc");
    } finally {
      await agentA.stop();
      await agentB.stop();
      store.close();
    }
  });
});
