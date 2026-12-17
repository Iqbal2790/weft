import { describe, expect, it } from "vitest";
import { createGatewayApp, SqliteStateStore } from "@weft/gateway";
import {
  resolveTunnelDriver,
  startNodeAgent,
  type TunnelDriver,
  type WorkloadRunner,
} from "@weft/cli";

describe("weft Phase 3 — Release History, Rollback, Tunnel Drivers & Status UI", () => {
  it("tracks release history, rolls back to previous or specific revision, and reconciles node agent", async () => {
    const store = new SqliteStateStore(":memory:");
    const gw = createGatewayApp({ store, adminToken: "adm" });

    const deployImage = async (image: string, release: string) =>
      gw.request("http://gw/_weft/deploy", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer adm" },
        body: JSON.stringify({
          apps: [
            {
              name: "web",
              host: "web.example.com",
              release,
              access: { mode: "public" },
              state: { mode: "stateless" },
              deploy: { type: "docker", image, port: 3000 },
              routing: { strategy: "priority", nodes: [{ name: "n1", priority: 10 }] },
            },
          ],
        }),
      });

    expect((await deployImage("ghcr.io/org/web:v1", "v1")).status).toBe(200);
    expect((await deployImage("ghcr.io/org/web:v2", "v2")).status).toBe(200);
    expect((await deployImage("ghcr.io/org/web:v3", "v3")).status).toBe(200);

    const startedImages: string[] = [];
    const workload: WorkloadRunner = {
      async start(t) {
        startedImages.push(t.image);
      },
      async stop() {},
    };

    const agent = await startNodeAgent({
      gatewayUrl: "http://gw",
      nodeName: "n1",
      priority: 10,
      origin: "http://127.0.0.1:19999",
      token: "adm",
      apps: ["web"],
      heartbeatIntervalMs: 60_000,
      workloadRunner: workload,
      fetchImpl: (input, init) => gw.fetch(new Request(input, init)),
    });

    try {
      expect(startedImages).toEqual(["ghcr.io/org/web:v3"]);

      // Roll back to previous revision (v2)
      const rb1 = await gw.request("http://gw/_weft/rollback", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer adm" },
        body: JSON.stringify({ appName: "web" }),
      });
      expect(rb1.status).toBe(200);
      const rb1Body = await rb1.json();
      expect(rb1Body.rolledBackTo).toBe(2);
      expect(rb1Body.release.image).toBe("ghcr.io/org/web:v2");

      // Agent reconciles automatically on next tick
      await agent.tick();
      expect(startedImages).toEqual(["ghcr.io/org/web:v3", "ghcr.io/org/web:v2"]);

      // Roll back explicitly to rev 1 (v1)
      const rb2 = await gw.request("http://gw/_weft/rollback", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer adm" },
        body: JSON.stringify({ appName: "web", revision: 1 }),
      });
      expect(rb2.status).toBe(200);
      await agent.tick();
      expect(startedImages).toEqual([
        "ghcr.io/org/web:v3",
        "ghcr.io/org/web:v2",
        "ghcr.io/org/web:v1",
      ]);

      // Verify release history list (newest first: rev 5 -> rev 1)
      const relRes = await gw.request("http://gw/_weft/releases/web", {
        headers: { authorization: "Bearer adm" },
      });
      expect(relRes.status).toBe(200);
      const relData = await relRes.json();
      expect(relData.currentRelease).toBe("v1");
      expect(relData.releases).toHaveLength(5);
      expect(relData.releases[0].rollbackFrom).toBe(1);
    } finally {
      await agent.stop();
      store.close();
    }
  });

  it("serves read-only /_weft/ui HTML dashboard with admin auth enforcement", async () => {
    const store = new SqliteStateStore(":memory:");
    const gw = createGatewayApp({ store, adminToken: "secret-ui" });

    try {
      await gw.request("http://gw/_weft/deploy", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret-ui" },
        body: JSON.stringify({
          apps: [
            {
              name: "dashboard-test",
              host: "dash.example.com",
              release: "v1.2.3",
              access: { mode: "private", auth: { type: "bearer", token: "t" } },
              state: { mode: "single-writer" },
              deploy: { type: "docker", image: "ghcr.io/org/dash:v1.2.3", port: 8080 },
              routing: { strategy: "priority", nodes: [{ name: "node-alpha", priority: 10 }] },
            },
          ],
        }),
      });

      const unauth = await gw.request("http://gw/_weft/ui");
      expect(unauth.status).toBe(401);

      const ok = await gw.request("http://gw/_weft/ui", {
        headers: { authorization: "Bearer secret-ui" },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toContain("text/html");
      const html = await ok.text();
      expect(html).toContain("weft gateway");
      expect(html).toContain("dashboard-test");
      expect(html).toContain("node-alpha");
      expect(html).toContain("v1.2.3");
    } finally {
      store.close();
    }
  });

  it("supports pluggable tunnel drivers (built-in and custom)", async () => {
    expect(resolveTunnelDriver("cloudflared").name).toBe("cloudflared");
    expect(resolveTunnelDriver("command").name).toBe("command");
    expect(resolveTunnelDriver("direct").name).toBe("direct");
    expect(() => resolveTunnelDriver("unknown-driver")).toThrow(/Unknown tunnel driver/);

    const direct = await resolveTunnelDriver("direct").start({ originUrl: "https://node.local/" });
    expect(direct.origin).toBe("https://node.local");

    // Verify custom TunnelDriver injection in startNodeAgent
    const store = new SqliteStateStore(":memory:");
    const gw = createGatewayApp({ store });
    let stoppedTunnel = false;

    const customDriver: TunnelDriver = {
      name: "command",
      async start() {
        return {
          origin: "https://custom-tunnel.example.net",
          stop: () => {
            stoppedTunnel = true;
          },
        };
      },
    };

    const agent = await startNodeAgent({
      gatewayUrl: "http://gw",
      nodeName: "custom-node",
      priority: 10,
      tunnelDriver: customDriver,
      heartbeatIntervalMs: 60_000,
      fetchImpl: (input, init) => gw.fetch(new Request(input, init)),
    });

    try {
      expect(agent.origin).toBe("https://custom-tunnel.example.net");
      const node = await store.getNode("custom-node");
      expect(node?.origin).toBe("https://custom-tunnel.example.net");
    } finally {
      await agent.stop();
      expect(stoppedTunnel).toBe(true);
      store.close();
    }
  });
});
