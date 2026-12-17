import type { GatewayStatusResponse, NodeStatus } from "@weft/shared";

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function statusColor(status: NodeStatus): string {
  switch (status) {
    case "online":
      return "#22c55e";
    case "degraded":
      return "#f59e0b";
    case "sleeping":
      return "#38bdf8";
    default:
      return "#ef4444";
  }
}

export function renderStatusHtml(status: GatewayStatusResponse): string {
  const appCards =
    status.apps.length === 0
      ? `<p class="empty">No apps deployed.</p>`
      : status.apps
          .map((app) => {
            const rows = app.nodes
              .map((n) => {
                const age = n.lastHeartbeatMs
                  ? `${Math.max(0, Math.round((status.serverTimeMs - n.lastHeartbeatMs) / 1000))}s ago`
                  : "never";
                const color = statusColor(n.status);
                return `<tr>
                  <td><code>${esc(n.name)}</code></td>
                  <td>${n.priority}</td>
                  <td><span class="dot" style="background:${color}"></span>${esc(n.status)}</td>
                  <td>${esc(age)}</td>
                  <td><code>${esc(n.release ?? "-")}</code></td>
                  <td><code>${esc(n.origin || "(none)")}</code></td>
                  <td>${n.hasWake ? "yes" : "no"}</td>
                </tr>`;
              })
              .join("\n");

            return `<section class="card">
              <div class="card-head">
                <div>
                  <h2>${esc(app.name)}</h2>
                  <div class="meta">
                    <code>${esc(app.host)}</code>
                    <span>&middot;</span>
                    <span>${esc(app.accessMode)}</span>
                    <span>&middot;</span>
                    <span>${esc(app.stateMode)}</span>
                    ${app.leaseHolder ? `<span>&middot;</span><span>leader: <code>${esc(app.leaseHolder)}</code></span>` : ""}
                  </div>
                </div>
                <div class="rel">release: <code>${esc(app.release)}</code></div>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Node</th>
                    <th>Priority</th>
                    <th>Status</th>
                    <th>Heartbeat</th>
                    <th>Release</th>
                    <th>Origin</th>
                    <th>Wake</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>
            </section>`;
          })
          .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="10" />
  <title>weft — Gateway Status</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #0b0f14; color: #e2e8f0; padding: 24px; }
    header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid #1e293b; padding-bottom: 12px; margin-bottom: 20px; }
    h1 { font-size: 18px; margin: 0; letter-spacing: 0.04em; }
    .ts { font-size: 12px; color: #94a3b8; }
    .card { background: #111827; border: 1px solid #1e293b; border-radius: 6px; padding: 16px; margin-bottom: 16px; }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
    h2 { font-size: 15px; margin: 0 0 4px 0; }
    .meta, .rel { font-size: 12px; color: #94a3b8; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-top: 1px solid #1e293b; }
    th { color: #94a3b8; font-weight: 600; border-top: none; }
    .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
    .empty { color: #94a3b8; font-size: 13px; }
    code { color: #cbd5e1; }
  </style>
</head>
<body>
  <header>
    <h1>weft gateway</h1>
    <div class="ts">snapshot: ${esc(new Date(status.serverTimeMs).toISOString())} (auto-refresh 10s)</div>
  </header>
  ${appCards}
</body>
</html>`;
}
