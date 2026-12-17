# weft — Technical Architecture & Specification

`weft` is a control plane, edge reverse proxy, and node agent designed to expose workloads deployed across heterogeneous, intermittent compute nodes through a single HTTP(S) entrypoint.

---

## 1. System Topology

```text
                         [ Client / API Consumer ]
                                     │
                                     ▼  HTTPS (Single Entrypoint)
          ╔══════════════════════════════════════════════════════╗
          ║            weft-gateway (Hono / Fetch API)           ║
          ║    Edge Runtime (Workers/Deno) or Self-Hosted Node   ║
          ║ ──────────────────────────────────────────────────── ║
          ║  • Access Gate (public | private token auth)         ║
          ║  • Node Registry & Heartbeat TTL State               ║
          ║  • Priority / Round-Robin Failover Proxy             ║
          ║  • Wake-on-Demand Coordinator (deduplicated)         ║
          ║  • Leader Lease Manager (single-writer fencing)      ║
          ╚══════════════════════════════════════════════════════╝
                  │                   │                   │
             (Reverse proxy to each node's outbound tunnel origin)
                  ▼                   ▼                   ▼
        ┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
        │ node-vps-1       │ │ node-homelab     │ │ node-vm-sleep    │
        │ Priority: 10     │ │ Priority: 20     │ │ Priority: 30     │
        │ Always-on VPS    │ │ Intermittent NAT │ │ Auto-suspend VM  │
        │ ──────────────── │ │ ──────────────── │ │ ──────────────── │
        │ • weft-agent     │ │ • weft-agent     │ │ • weft-agent     │
        │ • cloudflared    │ │ • cloudflared    │ │ • cloudflared    │
        │ • OCI container  │ │ • OCI container  │ │ • OCI container  │
        └────────┬─────────┘ └────────┬─────────┘ └────────┬─────────┘
                 └────────────────────┼────────────────────┘
                                      ▼
         [ External DB (SQL/KV) or S3-Compatible Object Store (WAL) ]
```

### Architectural Rationale
1. **No Consensus / Quorum:** Raft-based orchestrators require `N/2 + 1` online nodes to maintain availability. `weft` assumes intermittent availability (down to 1 active node or 0 awake nodes) and delegates routing/leasing state to a lightweight, always-available edge gateway.
2. **Outbound-Only Node Connectivity:** Nodes behind CGNAT, dynamic residential IPs, or ephemeral VM networks establish outbound tunnels via `cloudflared`. No inbound firewall rules or static public IPs are required.
3. **Runtime Portability:** `weft-gateway` targets the standard Web Fetch API via Hono, allowing deployment on serverless edge runtimes or self-hosted Node/Bun instances via a pluggable `StateStore` adapter.

---

## 2. Core Components

### 2.1 `weft-gateway`
HTTP reverse proxy and control-plane API.

**Control-Plane Endpoints (authenticated via node/admin tokens):**
- `POST /_weft/nodes/register` — Registers a node, its tunnel origin URL, priority, and capabilities.
- `POST /_weft/nodes/heartbeat` — Updates node liveness TTL, local container health, and current release digest; returns desired release manifest.
- `POST /_weft/leases/acquire` — Atomically acquires or renews a time-bounded leader lease (`single-writer` apps).
- `POST /_weft/deploy` — Updates app manifest and target release revision.
- `GET /_weft/status` — Returns live cluster topology, node health states, circuit-breaker windows, and lease holders.

**Data-Plane Behavior:**
- Resolves target app by `Host` header.
- Enforces `access` policy (`public` or `private` Bearer/header validation) prior to upstream dispatch.
- Selects candidate nodes ordered by `priority` (ascending) or `round-robin`, filtering out nodes with expired heartbeats or active circuit-breaker cooldowns.
- **Passive Failover:** On upstream connection timeout (`connect_timeout_ms`), transport error, or configured `failover_statuses` (`502`, `503`, `504`), marks the node `degraded` for `cooldown_ms` and retries the next candidate.
- **Wake-on-Demand:** If no candidate is `online` and a `sleeping` node defines a `wake` driver, invokes the wake hook (deduplicated via an in-flight lock), waits up to `wake.timeout_ms` for a `ready` heartbeat, and proxies the request. If the wait budget is exceeded, returns `503 Service Unavailable` with `Retry-After` while wake continues asynchronously.

### 2.2 `weft-agent`
Lightweight daemon running on each compute node.

**Lifecycle:**
1. **Tunnel Supervision:** Spawns and supervises `cloudflared` (or future tunnel driver) targeting the local workload port(s).
2. **Heartbeat & Reconciliation:** Sends heartbeats every `heartbeat_interval_sec` (default `10s`). Compares `desired_release` from the gateway response against the local running image digest.
3. **Pull-Before-Ready:** When a new release is detected — or when a suspended/offline node boots — `weft-agent` pulls the OCI image, performs a container swap, validates the local `healthcheck` endpoint, and only then reports `status: ready`.
4. **Lease & State Lifecycle (`single-writer`):** Before starting a `single-writer` container, acquires the leader lease, executes `litestream restore` from S3-compatible storage, starts the container alongside `litestream replicate`, and renews the lease periodically. If lease renewal fails (`409 Conflict`), immediately stops the local container (fencing) to prevent dual writes.

### 2.3 `weft` CLI
- `weft init` — Generates `weft.yaml` and gateway configuration.
- `weft join` — Bootstraps `cloudflared` + `weft-agent` on the host and registers it with the gateway.
- `weft deploy` — Pushes manifest/release updates to `weft-gateway`.
- `weft status` — Renders node liveness, latency/health state, release convergence, and lease ownership.
- `weft wake <node>` — Manually triggers and verifies a node's wake driver.

---

## 3. Manifest Specification (`weft.yaml`)

```yaml
version: 1

gateway:
  url: https://edge.example.com
  runtime: edge-fetch # edge-fetch | self-hosted

apps:
  internal-api:
    host: internal.example.com
    access:
      mode: private # public | private
      auth:
        type: bearer
        token_env: WEFT_INTERNAL_TOKEN
    state:
      mode: single-writer # stateless | external-db | single-writer
      lease_ttl_sec: 30
      replication:
        driver: litestream
        replica_url: s3://bucket-name/internal-api
    deploy:
      type: docker
      image: ghcr.io/org/internal-api:latest
      port: 4242
      healthcheck: /health
    routing:
      strategy: priority # priority | round-robin
      connect_timeout_ms: 3000
      cooldown_ms: 30000
      failover_statuses: [502, 503, 504]
      nodes:
        - name: node-homelab
          priority: 10
        - name: node-vm-sleep
          priority: 20
          wake:
            driver: webhook # webhook | command
            url: https://control.example.com/wake/node-vm-sleep
            method: POST
            timeout_ms: 25000

  public-web:
    host: app.example.com
    access:
      mode: public
    state:
      mode: external-db
    deploy:
      type: docker
      image: ghcr.io/org/public-web:latest
      port: 3000
      healthcheck: /api/health
    routing:
      strategy: priority
      nodes:
        - name: node-vps-a
          priority: 10
        - name: node-vps-b
          priority: 20
        - name: node-homelab
          priority: 30
```

---

## 4. State Consistency Model

| Mode | Topology | Failover Latency | Consistency Mechanism |
| :--- | :--- | :--- | :--- |
| **`stateless`** | Active-Active | Sub-second | None required |
| **`external-db`** | Active-Active | Sub-second | Delegated to external managed/distributed DB |
| **`single-writer`** | Active-Passive | `lease_ttl_sec` + WAL restore | Atomic leader lease + fencing + continuous S3 WAL replication |

### Fencing Guarantees (`single-writer`)
- Only the current lease holder is eligible to receive proxied traffic.
- Lease TTL is bounded (e.g., `30s`) with renewal at `TTL / 3` (`10s`).
- On network partition, if the primary fails to renew before TTL expiration, `weft-agent` terminates the writable container locally before any standby node can acquire the lease and restore from object storage.

---

## 5. Failure & Recovery Flows

### 5.1 Provider / Host Outage
1. Request arrives at `weft-gateway` for `app.example.com`.
2. Gateway dispatches to `node-vps-a` (priority 10).
3. Upstream fails (timeout or `502`/`503` due to disconnected tunnel).
4. Gateway places `node-vps-a` in `degraded` state for `cooldown_ms` and retries `node-vps-b` (priority 20).
5. `node-vps-b` serves `200 OK`. Subsequent requests bypass `node-vps-a` until cooldown expires or a fresh `ready` heartbeat arrives.

### 5.2 Cold Wake on Demand (All Primary Nodes Offline)
1. Request arrives for `internal.example.com`.
2. `node-homelab` has an expired heartbeat (`offline`).
3. Gateway identifies `node-vm-sleep` as `sleeping` with a configured `wake` driver.
4. Gateway acquires an in-flight wake lock (preventing thundering-herd wake calls) and invokes the webhook.
5. `node-vm-sleep` boots -> `weft-agent` reconciles target release -> starts tunnel -> emits `ready` heartbeat.
6. Gateway forwards the held request (or clients retry after `Retry-After`) and completes the response.

---

## 6. Storage Adapter Interface

To keep `weft-gateway` decoupled from any single hosting environment:

```ts
export interface StateStore {
  getAppByHost(host: string): Promise<AppConfig | null>;
  upsertApp(app: AppConfig): Promise<void>;
  listNodes(appName: string): Promise<NodeRecord[]>;
  upsertHeartbeat(payload: NodeHeartbeat): Promise<void>;
  markNodeDegraded(nodeName: string, degradedUntilMs: number): Promise<void>;
  acquireLease(appName: string, nodeName: string, ttlSec: number): Promise<LeaseResult>;
  acquireWakeLock(nodeName: string, ttlMs: number): Promise<boolean>;
}
```

- **Edge adapter:** KV/SQLite-at-edge + atomic coordination object (for `acquireLease` and `acquireWakeLock`).
- **Self-hosted adapter:** Local SQLite (`better-sqlite3` / `bun:sqlite`) or in-memory store for development/testing.

---

## 7. Phased Implementation Roadmap

### Phase 1 — Core Failover & Wake MVP
- [x] Monorepo scaffold (`packages/shared`, `packages/gateway`, `packages/cli`).
- [x] `weft-gateway` (Hono): Host routing, `public`/`private` Bearer auth, node registry + heartbeat API, priority failover with circuit breaker, and webhook Wake-on-Demand.
- [x] `weft-agent` & CLI: `weft join` (`cloudflared` supervision + heartbeat loop), `weft deploy`, `weft status`, and OCI pull/restart reconciliation.
- [x] Local integration test harness (1 gateway + 2 mock origin nodes verifying automatic failover and wake hook deduplication).

### Phase 2 — Stateful `single-writer` Support
- [x] Atomic `acquireLease` implementation for both edge (`DurableObjectStateStore` / `WeftCoordinatorDO`) and self-hosted (`SqliteStateStore` via `node:sqlite`) `StateStore` adapters.
- [x] `Litestream` wrapper & `LeaseManager` in `weft-agent` (restore-on-promote, replicate-on-run, fence-on-lease-loss).
- [x] Integration tests verifying `single-writer` lease fencing, standby promotion, and Litestream lifecycle.
- [ ] Live production trial with a real SQLite-backed private service across an intermittent host + auto-suspending VM.

### Phase 3 — Operational Polish
- [x] Release history & `weft rollback` (`GET /_weft/releases/:app`, `POST /_weft/rollback`, `weft releases`, `weft rollback`).
- [x] Pluggable tunnel driver interface (`cloudflared`, `command` for `rathole`/`frp`/custom tunnels, `direct`).
- [x] Minimal read-only status UI (`GET /_weft/ui`).

---

## 8. Non-Goals
- **Not a cluster scheduler:** Does not schedule multi-container pods across nodes or manage overlay CNI networking.
- **Not a custom transport protocol:** Delegates NAT traversal and TLS tunneling to established tools (`cloudflared` by default).
- **Not a bulk media proxy:** Large binary/video payloads should be served directly from object storage/CDN rather than proxied through the gateway.
