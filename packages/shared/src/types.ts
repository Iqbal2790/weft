export type AccessMode = "public" | "private";
export type StateMode = "stateless" | "external-db" | "single-writer";
export type RoutingStrategy = "priority" | "round-robin";
export type NodeStatus = "online" | "degraded" | "sleeping" | "offline";

export interface WakeWebhookConfig {
  driver: "webhook";
  url: string;
  method?: "POST" | "GET" | "PUT";
  headers?: Record<string, string>;
  body?: string;
  timeout_ms?: number;
}

export interface WakeCommandConfig {
  driver: "command";
  command: string;
  timeout_ms?: number;
}

export type WakeConfig = WakeWebhookConfig | WakeCommandConfig;

export interface AppNodeConfig {
  name: string;
  priority: number;
  origin?: string;
  wake?: WakeConfig;
}

export interface AccessConfig {
  mode: AccessMode;
  auth?: {
    type: "bearer";
    token_env?: string;
    token?: string;
  };
}

export interface StateConfig {
  mode: StateMode;
  lease_ttl_sec?: number;
  replication?: {
    driver: "litestream";
    replica_url: string;
    db_path?: string;
  };
}

export interface DeployConfig {
  type: "docker";
  image: string;
  port: number;
  healthcheck?: string;
  env?: Record<string, string>;
}

export interface RoutingConfig {
  strategy: RoutingStrategy;
  connect_timeout_ms?: number;
  cooldown_ms?: number;
  heartbeat_ttl_ms?: number;
  failover_statuses?: number[];
  nodes: AppNodeConfig[];
}

export interface AppConfig {
  name: string;
  host: string;
  release?: string;
  access: AccessConfig;
  state: StateConfig;
  deploy: DeployConfig;
  routing: RoutingConfig;
}

export interface WeftManifest {
  version: 1;
  gateway: {
    url: string;
    runtime: "edge-fetch" | "self-hosted";
  };
  apps: Record<string, Omit<AppConfig, "name">>;
}

export interface NodeRecord {
  name: string;
  origin: string;
  priority: number;
  apps: string[];
  status: NodeStatus;
  releaseByApp: Record<string, string>;
  lastHeartbeatMs: number;
  degradedUntilMs: number;
  wake?: WakeConfig;
}

export interface NodeRegisterPayload {
  name: string;
  origin: string;
  priority?: number;
  apps?: string[];
  wake?: WakeConfig;
}

export interface NodeHeartbeatPayload {
  name: string;
  origin?: string;
  status: "ready" | "syncing" | "sleeping";
  releaseByApp?: Record<string, string>;
  apps?: string[];
}

export interface DesiredReleaseSpec {
  image: string;
  release: string;
  port: number;
  healthcheck?: string;
  stateMode: StateMode;
  leaseTtlSec: number;
  replication?: StateConfig["replication"];
}

export interface NodeHeartbeatResponse {
  ok: true;
  serverTimeMs: number;
  desiredReleases: Record<string, DesiredReleaseSpec>;
}

export interface LeaseResult {
  acquired: boolean;
  holder: string | null;
  expiresAtMs: number;
}

export interface DeployPayload {
  apps: AppConfig[];
}

export interface ReleaseRecord {
  revision: number;
  appName: string;
  image: string;
  release: string;
  deployedAtMs: number;
  rollbackFrom?: number;
}

export interface RollbackPayload {
  appName: string;
  revision?: number;
}

export interface GatewayStatusResponse {
  serverTimeMs: number;
  apps: Array<{
    name: string;
    host: string;
    accessMode: AccessMode;
    stateMode: StateMode;
    release: string;
    image: string;
    leaseHolder: string | null;
    nodes: Array<{
      name: string;
      origin: string;
      priority: number;
      status: NodeStatus;
      lastHeartbeatMs: number;
      degradedUntilMs: number;
      release?: string;
      hasWake: boolean;
    }>;
  }>;
}

export interface StateStore {
  getAppByHost(host: string): Promise<AppConfig | null>;
  getAppByName(name: string): Promise<AppConfig | null>;
  listApps(): Promise<AppConfig[]>;
  upsertApp(app: AppConfig): Promise<void>;

  getNode(name: string): Promise<NodeRecord | null>;
  listNodes(): Promise<NodeRecord[]>;
  upsertNode(node: NodeRecord): Promise<void>;
  markNodeDegraded(nodeName: string, degradedUntilMs: number): Promise<void>;

  acquireLease(appName: string, nodeName: string, ttlSec: number, nowMs?: number): Promise<LeaseResult>;
  releaseLease?(appName: string, nodeName: string): Promise<boolean>;
  getLease(appName: string, nowMs?: number): Promise<LeaseResult>;

  acquireWakeLock(nodeName: string, ttlMs: number, nowMs?: number): Promise<boolean>;
  releaseWakeLock(nodeName: string): Promise<void>;

  appendRelease(record: Omit<ReleaseRecord, "revision">): Promise<ReleaseRecord>;
  listReleases(appName: string): Promise<ReleaseRecord[]>;
}
