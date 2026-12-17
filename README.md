# weft

**Multi-host failover, edge routing, and wake-on-demand for heterogeneous and intermittent infrastructure.**

`weft` is a lightweight deployment and routing layer that unifies disparate compute nodes — multi-region VPS instances, auto-suspending VMs, and self-hosted hardware behind NAT — under a single HTTP(S) entrypoint.

Rather than reimplementing tunneling, container orchestration, or database replication, `weft` composes existing open-source primitives with a portable edge gateway and a pull-based node agent:

| Layer | Primitive | Responsibility |
| :--- | :--- | :--- |
| **Edge Gateway & Control Plane** | **Hono** (Web Fetch API) | Single entrypoint, auth gate, circuit-breaking failover proxy, wake orchestration, lease coordination (runs on edge runtimes or self-hosted Node/Bun) |
| **Outbound Tunnel** | **`cloudflared`** (default driver) | Zero-NAT, zero-port-forward origin exposure across residential, corporate, and ephemeral networks |
| **Workload Runtime** | **Docker / OCI** | Pull-based container deployment and local health checks |
| **Local State Replication** | **Litestream** + S3-compatible storage | Continuous SQLite WAL streaming for `single-writer` active-passive failover |

---

## Key Properties

- **No Quorum Requirement:** Operates reliably even when only 1 node is online or all nodes are suspended — avoiding the split-brain and write-stall failure modes of Raft/consensus clusters on intermittent hardware.
- **Deterministic Failover:** Priority-ordered or round-robin routing with passive circuit breaking on transport errors, connect timeouts, and configurable upstream `5xx` statuses.
- **Wake-on-Demand:** Triggers pluggable wake drivers (HTTP webhook, provider API, or command hook) with request deduplication when all active nodes are unreachable.
- **Pull-Based Release Reconciliation:** Online nodes pull new releases immediately; suspended or offline nodes reconcile to the latest manifest before advertising readiness.
- **Explicit State Tiers:** First-class support for `stateless`, `external-db`, and `single-writer` (fenced leader lease + WAL replication) workloads.
- **Public & Private Ingress:** Per-host access control (`public` or `private` via Bearer/header token or upstream Zero Trust) enforced at the gateway.

---

## CLI Overview

```bash
# Scaffold weft.yaml and initialize the gateway runtime
weft init

# Register a node, start the outbound tunnel, and run the heartbeat/sync agent
weft join --gateway https://edge.example.com --token <join-token> --name node-a --priority 10

# Publish a manifest/release revision to the control plane
weft deploy -f weft.yaml

# Inspect release history or roll back to a previous revision
weft releases <app>
weft rollback <app> [--revision <n>]

# Inspect node liveness, active leases, and release convergence
weft status
```

---

## Documentation

- **[ARCHITECTURE.md](./ARCHITECTURE.md)** — System topology, gateway/agent protocols, `weft.yaml` specification, lease fencing, failure flows, and phased roadmap.

## Status

**Phases 1–3 Implemented & Verified Locally.**  
Monorepo (`@weft/shared`, `@weft/gateway`, `@weft/cli`) includes failover routing, private Bearer auth, Wake-on-Demand, atomic `DurableObjectStateStore` & `SqliteStateStore` (`node:sqlite`), `Litestream` + `LeaseManager` fencing, `weft rollback`, pluggable tunnel drivers, and read-only `/_weft/ui`.

## License

MIT
