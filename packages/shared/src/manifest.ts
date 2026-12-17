import YAML from "yaml";
import type { AppConfig, WeftManifest } from "./types.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
export const DEFAULT_COOLDOWN_MS = 30_000;
export const DEFAULT_HEARTBEAT_TTL_MS = 30_000;
export const DEFAULT_FAILOVER_STATUSES = [502, 503, 504];
export const DEFAULT_LEASE_TTL_SEC = 30;
export const DEFAULT_WAKE_TIMEOUT_MS = 25_000;

export function parseWeftManifest(rawYaml: string, env: Record<string, string | undefined> = {}): {
  manifest: WeftManifest;
  apps: AppConfig[];
} {
  const parsed = YAML.parse(rawYaml) as Partial<WeftManifest> | null;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid weft.yaml: document must be a YAML mapping");
  }
  if (parsed.version !== 1) {
    throw new Error(`Unsupported weft.yaml version: ${String(parsed.version)} (expected 1)`);
  }
  if (!parsed.gateway?.url) {
    throw new Error("Invalid weft.yaml: gateway.url is required");
  }
  if (!parsed.apps || typeof parsed.apps !== "object" || Object.keys(parsed.apps).length === 0) {
    throw new Error("Invalid weft.yaml: at least one app must be defined under apps");
  }

  const apps: AppConfig[] = [];
  for (const [name, cfg] of Object.entries(parsed.apps)) {
    if (!cfg.host) {
      throw new Error(`App "${name}" is missing required field: host`);
    }
    if (!cfg.deploy?.image || !cfg.deploy?.port) {
      throw new Error(`App "${name}" must define deploy.image and deploy.port`);
    }
    if (!cfg.routing?.nodes || cfg.routing.nodes.length === 0) {
      throw new Error(`App "${name}" must define at least one node under routing.nodes`);
    }

    const accessMode = cfg.access?.mode ?? "public";
    let resolvedToken = cfg.access?.auth?.token;
    if (!resolvedToken && cfg.access?.auth?.token_env) {
      resolvedToken = env[cfg.access.auth.token_env];
    }

    apps.push({
      name,
      host: cfg.host.toLowerCase(),
      release: cfg.release ?? cfg.deploy.image,
      access: {
        mode: accessMode,
        auth: cfg.access?.auth
          ? {
              type: "bearer",
              token_env: cfg.access.auth.token_env,
              token: resolvedToken,
            }
          : undefined,
      },
      state: {
        mode: cfg.state?.mode ?? "stateless",
        lease_ttl_sec: cfg.state?.lease_ttl_sec ?? DEFAULT_LEASE_TTL_SEC,
        replication: cfg.state?.replication,
      },
      deploy: {
        type: "docker",
        image: cfg.deploy.image,
        port: cfg.deploy.port,
        healthcheck: cfg.deploy.healthcheck,
        env: cfg.deploy.env,
      },
      routing: {
        strategy: cfg.routing.strategy ?? "priority",
        connect_timeout_ms: cfg.routing.connect_timeout_ms ?? DEFAULT_CONNECT_TIMEOUT_MS,
        cooldown_ms: cfg.routing.cooldown_ms ?? DEFAULT_COOLDOWN_MS,
        heartbeat_ttl_ms: cfg.routing.heartbeat_ttl_ms ?? DEFAULT_HEARTBEAT_TTL_MS,
        failover_statuses: cfg.routing.failover_statuses ?? DEFAULT_FAILOVER_STATUSES,
        nodes: cfg.routing.nodes.map((n) => ({
          name: n.name,
          priority: n.priority ?? 100,
          origin: n.origin,
          wake: n.wake,
        })),
      },
    });
  }

  return {
    manifest: {
      version: 1,
      gateway: {
        url: parsed.gateway.url.replace(/\/+$/, ""),
        runtime: parsed.gateway.runtime ?? "edge-fetch",
      },
      apps: parsed.apps,
    },
    apps,
  };
}
