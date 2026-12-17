import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseWeftManifest,
  type DeployPayload,
  type GatewayStatusResponse,
  type ReleaseRecord,
} from "@weft/shared";
import { startNodeAgent } from "./agent.js";
import type { TunnelDriverName } from "./tunnel.js";

const STARTER_MANIFEST = `version: 1

gateway:
  url: http://127.0.0.1:8787
  runtime: edge-fetch # edge-fetch | self-hosted

apps:
  example-web:
    host: app.local.test
    access:
      mode: public # public | private
    state:
      mode: stateless # stateless | external-db | single-writer
    deploy:
      type: docker
      image: ghcr.io/org/example-web:latest
      port: 3000
      healthcheck: /health
    routing:
      strategy: priority
      connect_timeout_ms: 3000
      cooldown_ms: 30000
      failover_statuses: [502, 503, 504]
      nodes:
        - name: node-primary
          priority: 10
        - name: node-standby
          priority: 20
`;

export function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const key = arg.slice(1);
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export async function cmdInit(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const filePath = resolve(String(flags.file ?? flags.f ?? "weft.yaml"));
  if (existsSync(filePath) && !flags.force) {
    throw new Error(`${filePath} already exists (pass --force to overwrite)`);
  }
  writeFileSync(filePath, STARTER_MANIFEST, "utf8");
  console.log(`Created ${filePath}`);
}

export async function cmdDeploy(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const filePath = resolve(String(flags.file ?? flags.f ?? "weft.yaml"));
  const raw = readFileSync(filePath, "utf8");
  const { manifest, apps } = parseWeftManifest(raw, process.env);

  const gatewayUrl = String(flags.gateway ?? manifest.gateway.url).replace(/\/+$/, "");
  const token = String(flags.token ?? process.env.WEFT_ADMIN_TOKEN ?? "");

  const payload: DeployPayload = { apps };
  const res = await fetch(`${gatewayUrl}/_weft/deploy`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`Deploy failed (HTTP ${res.status}): ${await res.text()}`);
  }

  const body = (await res.json()) as { deployed: string[] };
  console.log(`Deployed ${body.deployed.length} app(s) to ${gatewayUrl}: ${body.deployed.join(", ")}`);
}

export async function cmdStatus(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  let gatewayUrl = flags.gateway ? String(flags.gateway) : "";
  if (!gatewayUrl && existsSync(resolve("weft.yaml"))) {
    const { manifest } = parseWeftManifest(readFileSync(resolve("weft.yaml"), "utf8"), process.env);
    gatewayUrl = manifest.gateway.url;
  }
  if (!gatewayUrl) {
    throw new Error("Specify --gateway <url> or run in a directory containing weft.yaml");
  }

  const token = String(flags.token ?? process.env.WEFT_ADMIN_TOKEN ?? "");
  const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/_weft/status`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    throw new Error(`Status check failed (HTTP ${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as GatewayStatusResponse;
  if (data.apps.length === 0) {
    console.log("No apps deployed.");
    return;
  }

  for (const app of data.apps) {
    console.log(
      `\n${app.name} (${app.host}) [${app.accessMode} | ${app.stateMode}] release=${app.release}${
        app.leaseHolder ? ` leader=${app.leaseHolder}` : ""
      }`
    );
    for (const n of app.nodes) {
      const age = n.lastHeartbeatMs ? `${Math.round((data.serverTimeMs - n.lastHeartbeatMs) / 1000)}s ago` : "never";
      console.log(
        `  - ${n.name.padEnd(18)} prio=${String(n.priority).padEnd(4)} status=${n.status.padEnd(9)} hb=${age.padEnd(10)} origin=${n.origin || "(none)"}`
      );
    }
  }
}

export async function cmdWake(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const nodeName = positional[0];
  if (!nodeName) {
    throw new Error("Usage: weft wake <node-name> --gateway <url>");
  }

  let gatewayUrl = flags.gateway ? String(flags.gateway) : "";
  if (!gatewayUrl && existsSync(resolve("weft.yaml"))) {
    const { manifest } = parseWeftManifest(readFileSync(resolve("weft.yaml"), "utf8"), process.env);
    gatewayUrl = manifest.gateway.url;
  }
  if (!gatewayUrl) {
    throw new Error("Specify --gateway <url> or run in a directory containing weft.yaml");
  }

  const token = String(flags.token ?? process.env.WEFT_ADMIN_TOKEN ?? "");
  const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/_weft/wake/${encodeURIComponent(nodeName)}`, {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Wake failed (HTTP ${res.status}): ${text}`);
  }
  console.log(`Wake succeeded for ${nodeName}: ${text}`);
}

export async function cmdReleases(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const appName = positional[0];
  if (!appName) {
    throw new Error("Usage: weft releases <app-name> [--gateway <url>] [--token <tok>]");
  }

  let gatewayUrl = flags.gateway ? String(flags.gateway) : "";
  if (!gatewayUrl && existsSync(resolve("weft.yaml"))) {
    const { manifest } = parseWeftManifest(readFileSync(resolve("weft.yaml"), "utf8"), process.env);
    gatewayUrl = manifest.gateway.url;
  }
  if (!gatewayUrl) {
    throw new Error("Specify --gateway <url> or run in a directory containing weft.yaml");
  }

  const token = String(flags.token ?? process.env.WEFT_ADMIN_TOKEN ?? "");
  const res = await fetch(
    `${gatewayUrl.replace(/\/+$/, "")}/_weft/releases/${encodeURIComponent(appName)}`,
    { headers: token ? { authorization: `Bearer ${token}` } : {} }
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch releases (HTTP ${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as {
    appName: string;
    currentRelease: string;
    releases: ReleaseRecord[];
  };

  console.log(`\nReleases for ${data.appName} (current: ${data.currentRelease})`);
  for (const r of data.releases) {
    const rb = r.rollbackFrom ? ` [rollback -> rev ${r.rollbackFrom}]` : "";
    console.log(
      `  rev ${String(r.revision).padEnd(4)} ${new Date(r.deployedAtMs).toISOString()}  ${r.image}${rb}`
    );
  }
}

export async function cmdRollback(args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args);
  const appName = positional[0];
  if (!appName) {
    throw new Error("Usage: weft rollback <app-name> [--revision <n>] [--gateway <url>] [--token <tok>]");
  }

  let gatewayUrl = flags.gateway ? String(flags.gateway) : "";
  if (!gatewayUrl && existsSync(resolve("weft.yaml"))) {
    const { manifest } = parseWeftManifest(readFileSync(resolve("weft.yaml"), "utf8"), process.env);
    gatewayUrl = manifest.gateway.url;
  }
  if (!gatewayUrl) {
    throw new Error("Specify --gateway <url> or run in a directory containing weft.yaml");
  }

  const token = String(flags.token ?? process.env.WEFT_ADMIN_TOKEN ?? "");
  const revision = flags.revision ? Number(flags.revision) : undefined;
  const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/_weft/rollback`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ appName, ...(revision !== undefined ? { revision } : {}) }),
  });

  if (!res.ok) {
    throw new Error(`Rollback failed (HTTP ${res.status}): ${await res.text()}`);
  }

  const body = (await res.json()) as { rolledBackTo: number; release: ReleaseRecord };
  console.log(
    `Rolled back ${appName} to rev ${body.rolledBackTo} (${body.release.image}) — new rev ${body.release.revision}`
  );
}

export async function cmdJoin(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const gatewayUrl = String(flags.gateway ?? "");
  const nodeName = String(flags.name ?? "");
  if (!gatewayUrl || !nodeName) {
    throw new Error(
      "Usage: weft join --gateway <url> --name <node-name> [--port <local-port> | --origin <url>] [--tunnel-driver cloudflared|command|direct] [--tunnel-cmd <cmd>] [--priority 10] [--token <token>] [--docker]"
    );
  }

  const agent = await startNodeAgent({
    gatewayUrl,
    nodeName,
    priority: Number(flags.priority ?? 100),
    token: flags.token ? String(flags.token) : process.env.WEFT_NODE_TOKEN,
    origin: flags.origin ? String(flags.origin) : undefined,
    localPort: flags.port ? Number(flags.port) : undefined,
    tunnelToken: flags["tunnel-token"] ? String(flags["tunnel-token"]) : undefined,
    tunnelDriver: flags["tunnel-driver"]
      ? (String(flags["tunnel-driver"]) as TunnelDriverName)
      : undefined,
    tunnelCommand: flags["tunnel-cmd"] ? String(flags["tunnel-cmd"]) : undefined,
    enableDockerReconcile: Boolean(flags.docker),
    apps: flags.apps ? String(flags.apps).split(",").map((s) => s.trim()) : undefined,
  });

  console.log(`[weft-agent] joined ${gatewayUrl} as "${nodeName}" (${agent.origin}). Press Ctrl+C to stop.`);

  const shutdown = () => {
    console.log("\n[weft-agent] shutting down...");
    void agent.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
