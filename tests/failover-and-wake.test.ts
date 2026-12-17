import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseWeftManifest, type AppConfig } from "@weft/shared";
import { createGatewayApp, MemoryStateStore } from "@weft/gateway";
import { startNodeAgent } from "@weft/cli";

interface MockOrigin {
  url: string;
  server: Server;
  setStatus: (code: number) => void;
  close: () => Promise<void>;
}

async function startMockOrigin(label: string, initialStatus = 200): Promise<MockOrigin> {
  let statusCode = initialStatus;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(statusCode, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          origin: label,
          method: req.method,
          path: req.url,
          body: Buffer.concat(chunks).toString("utf8"),
          forwardedHost: req.headers["x-forwarded-host"],
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    server,
    setStatus: (code: number) => {
      statusCode = code;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const activeServers: MockOrigin[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.close();
  }
});

describe("weft Phase 1 — Failover, Auth, Wake-on-Demand & Lease Fencing", () => {
  it("parses weft.yaml and resolves bearer token from env", () => {
    const yaml = `
version: 1
gateway:
  url: https://edge.example.com/
  runtime: edge-fetch
apps:
  private-api:
    host: API.EXAMPLE.COM
    access:
      mode: private
      auth:
        type: bearer
        token_env: MY_SECRET
    state:
      mode: single-writer
    deploy:
      type: docker
      image: ghcr.io/org/api:v1
      port: 4242
    routing:
      strategy: priority
      nodes:
        - name: node-a
          priority: 10
`;
    const { manifest, apps } = parseWeftManifest(yaml, { MY_SECRET: "tok-123" });
    expect(manifest.gateway.url).toBe("https://edge.example.com");
    expect(apps).toHaveLength(1);
    expect(apps[0].host).toBe("api.example.com");
    expect(apps[0].access.auth?.token).toBe("tok-123");
    expect(apps[0].state.mode).toBe("single-writer");
  });

  it("fails over automatically from priority-10 node to priority-20 node on outage and 503", async () => {
    const nodeA = await startMockOrigin("node-a");
    const nodeB = await startMockOrigin("node-b");
    activeServers.push(nodeA, nodeB);

    const store = new MemoryStateStore();
    const gw = createGatewayApp({ store, adminToken: "admin-secret", nodeToken: "node-secret" });

    const appCfg: AppConfig = {
      name: "web",
      host: "app.example.com",
      access: { mode: "public" },
      state: { mode: "stateless" },
      deploy: { type: "docker", image: "ghcr.io/org/web:1", port: 3000 },
      routing: {
        strategy: "priority",
        connect_timeout_ms: 1500,
        cooldown_ms: 60_000,
        failover_statuses: [502, 503, 504],
        nodes: [
          { name: "node-a", priority: 10 },
          { name: "node-b", priority: 20 },
        ],
      },
    };

    // Deploy app
    const deployRes = await gw.request("http://gw/_weft/deploy", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer admin-secret",
      },
      body: JSON.stringify({ apps: [appCfg] }),
    });
    expect(deployRes.status).toBe(200);

    // Register both nodes
    for (const [name, origin, priority] of [
      ["node-a", nodeA.url, 10],
      ["node-b", nodeB.url, 20],
    ] as const) {
      const reg = await gw.request("http://gw/_weft/nodes/register", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer node-secret",
        },
        body: JSON.stringify({ name, origin, priority, apps: ["web"] }),
      });
      expect(reg.status).toBe(200);
    }

    // 1) Normal request hits priority-10 node-a
    const r1 = await gw.request("http://app.example.com/hello", {
      headers: { host: "app.example.com" },
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-weft-node")).toBe("node-a");
    expect((await r1.json()).origin).toBe("node-a");

    // 2) node-a returns 503 -> gateway fails over to node-b and preserves POST body
    nodeA.setStatus(503);
    const r2 = await gw.request("http://app.example.com/submit", {
      method: "POST",
      headers: { host: "app.example.com", "content-type": "text/plain" },
      body: "payload-data",
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-weft-node")).toBe("node-b");
    const r2Body = await r2.json();
    expect(r2Body.origin).toBe("node-b");
    expect(r2Body.body).toBe("payload-data");

    // 3) Verify status shows node-a degraded and node-b online
    const statusRes = await gw.request("http://gw/_weft/status", {
      headers: { authorization: "Bearer admin-secret" },
    });
    const status = await statusRes.json();
    const nodes = status.apps[0].nodes as Array<{ name: string; status: string }>;
    expect(nodes.find((n) => n.name === "node-a")?.status).toBe("degraded");
    expect(nodes.find((n) => n.name === "node-b")?.status).toBe("online");
  });

  it("enforces private bearer authentication at the gateway", async () => {
    const nodeA = await startMockOrigin("private-node");
    activeServers.push(nodeA);

    const store = new MemoryStateStore();
    const gw = createGatewayApp({ store });

    await gw.request("http://gw/_weft/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apps: [
          {
            name: "internal",
            host: "internal.example.com",
            access: { mode: "private", auth: { type: "bearer", token: "top-secret" } },
            state: { mode: "stateless" },
            deploy: { type: "docker", image: "ghcr.io/org/internal:1", port: 4242 },
            routing: { strategy: "priority", nodes: [{ name: "node-a", priority: 10 }] },
          },
        ],
      }),
    });

    await gw.request("http://gw/_weft/nodes/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "node-a", origin: nodeA.url, priority: 10, apps: ["internal"] }),
    });

    const unauth = await gw.request("http://internal.example.com/mcp", {
      headers: { host: "internal.example.com" },
    });
    expect(unauth.status).toBe(401);

    const wrong = await gw.request("http://internal.example.com/mcp", {
      headers: { host: "internal.example.com", authorization: "Bearer wrong" },
    });
    expect(wrong.status).toBe(401);

    const ok = await gw.request("http://internal.example.com/mcp", {
      headers: { host: "internal.example.com", authorization: "Bearer top-secret" },
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).origin).toBe("private-node");
  });

  it("triggers deduplicated wake-on-demand when all nodes are sleeping and serves concurrent requests", async () => {
    const sleepNode = await startMockOrigin("sleep-vm");
    activeServers.push(sleepNode);

    const store = new MemoryStateStore();
    let wakeCalls = 0;

    // Wake webhook server that simulates VM boot + heartbeat check-in after 120ms
    const wakeServer = createServer((_req, res) => {
      wakeCalls++;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ waking: true }));

      setTimeout(() => {
        void gw.request("http://gw/_weft/nodes/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "vm-sleep",
            origin: sleepNode.url,
            status: "ready",
            apps: ["tool"],
          }),
        });
      }, 120);
    });
    await new Promise<void>((resolve) => wakeServer.listen(0, "127.0.0.1", () => resolve()));
    const wakePort = (wakeServer.address() as AddressInfo).port;
    activeServers.push({
      url: `http://127.0.0.1:${wakePort}`,
      server: wakeServer,
      setStatus: () => {},
      close: () => new Promise<void>((resolve) => wakeServer.close(() => resolve())),
    });

    const gw = createGatewayApp({ store, wakePollIntervalMs: 30 });

    await gw.request("http://gw/_weft/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apps: [
          {
            name: "tool",
            host: "tool.example.com",
            access: { mode: "public" },
            state: { mode: "stateless" },
            deploy: { type: "docker", image: "ghcr.io/org/tool:1", port: 4000 },
            routing: {
              strategy: "priority",
              nodes: [
                {
                  name: "vm-sleep",
                  priority: 10,
                  wake: {
                    driver: "webhook",
                    url: `http://127.0.0.1:${wakePort}/wake`,
                    timeout_ms: 5000,
                  },
                },
              ],
            },
          },
        ],
      }),
    });

    // Fire 3 concurrent requests while vm-sleep is asleep
    const responses = await Promise.all([
      gw.request("http://tool.example.com/1", { headers: { host: "tool.example.com" } }),
      gw.request("http://tool.example.com/2", { headers: { host: "tool.example.com" } }),
      gw.request("http://tool.example.com/3", { headers: { host: "tool.example.com" } }),
    ]);

    expect(wakeCalls).toBe(1);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get("x-weft-node")).toBe("vm-sleep");
    }
  });

  it("enforces single-writer leader lease fencing", async () => {
    const nodeA = await startMockOrigin("writer-a");
    const nodeB = await startMockOrigin("writer-b");
    activeServers.push(nodeA, nodeB);

    const store = new MemoryStateStore();
    const gw = createGatewayApp({ store });

    await gw.request("http://gw/_weft/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apps: [
          {
            name: "sqlite-app",
            host: "db.example.com",
            access: { mode: "public" },
            state: { mode: "single-writer", lease_ttl_sec: 30 },
            deploy: { type: "docker", image: "ghcr.io/org/db:1", port: 4242 },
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

    await gw.request("http://gw/_weft/nodes/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "node-a", origin: nodeA.url, priority: 10, apps: ["sqlite-app"] }),
    });
    await gw.request("http://gw/_weft/nodes/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "node-b", origin: nodeB.url, priority: 20, apps: ["sqlite-app"] }),
    });

    // node-b acquires lease first
    const leaseB = await gw.request("http://gw/_weft/leases/acquire", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appName: "sqlite-app", nodeName: "node-b", ttlSec: 30 }),
    });
    expect(leaseB.status).toBe(200);

    // node-a is fenced out with 409 Conflict
    const leaseA = await gw.request("http://gw/_weft/leases/acquire", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appName: "sqlite-app", nodeName: "node-a", ttlSec: 30 }),
    });
    expect(leaseA.status).toBe(409);

    // Traffic routes ONLY to lease holder node-b even though node-a has higher priority (10 < 20)
    const res = await gw.request("http://db.example.com/write", {
      headers: { host: "db.example.com" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-weft-node")).toBe("node-b");
  });

  it("joins via weft-agent and fails over on hard connection refused outage", async () => {
    const nodeA = await startMockOrigin("agent-a");
    const nodeB = await startMockOrigin("agent-b");
    activeServers.push(nodeA, nodeB);

    const store = new MemoryStateStore();
    const gw = createGatewayApp({ store, nodeToken: "join-tok" });

    await gw.request("http://gw/_weft/deploy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apps: [
          {
            name: "svc",
            host: "svc.example.com",
            access: { mode: "public" },
            state: { mode: "stateless" },
            deploy: { type: "docker", image: "ghcr.io/org/svc:1", port: 8080 },
            routing: {
              strategy: "priority",
              connect_timeout_ms: 1000,
              nodes: [
                { name: "agent-a", priority: 10 },
                { name: "agent-b", priority: 20 },
              ],
            },
          },
        ],
      }),
    });

    const gatewayFetch: typeof fetch = (input, init) => gw.fetch(new Request(input, init));

    const agentA = await startNodeAgent({
      gatewayUrl: "http://gw",
      nodeName: "agent-a",
      priority: 10,
      origin: nodeA.url,
      token: "join-tok",
      apps: ["svc"],
      heartbeatIntervalMs: 60_000,
      fetchImpl: gatewayFetch,
    });
    const agentB = await startNodeAgent({
      gatewayUrl: "http://gw",
      nodeName: "agent-b",
      priority: 20,
      origin: nodeB.url,
      token: "join-tok",
      apps: ["svc"],
      heartbeatIntervalMs: 60_000,
      fetchImpl: gatewayFetch,
    });

    try {
      // Initial request goes to agent-a
      const r1 = await gw.request("http://svc.example.com/ping", {
        headers: { host: "svc.example.com" },
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-weft-node")).toBe("agent-a");

      // Hard-kill nodeA (ECONNREFUSED)
      await nodeA.close();

      // Next request transparently fails over to agent-b
      const r2 = await gw.request("http://svc.example.com/ping", {
        headers: { host: "svc.example.com" },
      });
      expect(r2.status).toBe(200);
      expect(r2.headers.get("x-weft-node")).toBe("agent-b");
    } finally {
      await agentA.stop();
      await agentB.stop();
    }
  });
});
