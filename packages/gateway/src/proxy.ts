import {
  DEFAULT_WAKE_TIMEOUT_MS,
  type NodeRecord,
  type StateStore,
  type WakeConfig,
} from "@weft/shared";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

export interface ProxyAttemptResult {
  ok: boolean;
  response?: Response;
  reason?: string;
}

export async function proxyToOrigin(params: {
  request: Request;
  bodyBytes: ArrayBuffer | null;
  origin: string;
  nodeName: string;
  timeoutMs: number;
  failoverStatuses: number[];
  fetchImpl: typeof fetch;
}): Promise<ProxyAttemptResult> {
  const incomingUrl = new URL(params.request.url);
  const baseOrigin = params.origin.replace(/\/+$/, "");
  const targetUrl = `${baseOrigin}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers();
  params.request.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  headers.set("x-forwarded-host", incomingUrl.host);
  headers.set("x-forwarded-proto", incomingUrl.protocol.replace(":", ""));
  headers.set("x-weft-node", params.nodeName);

  const method = params.request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && params.bodyBytes !== null;

  try {
    const response = await params.fetchImpl(targetUrl, {
      method,
      headers,
      body: hasBody ? params.bodyBytes : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(params.timeoutMs),
    });

    if (params.failoverStatuses.includes(response.status)) {
      return {
        ok: false,
        reason: `upstream_status_${response.status}`,
      };
    }

    const outHeaders = new Headers(response.headers);
    outHeaders.set("x-weft-node", params.nodeName);
    return {
      ok: true,
      response: new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: `transport_error:${message}`,
    };
  }
}

export async function triggerWakeAndWait(params: {
  nodeName: string;
  wake: WakeConfig;
  store: StateStore;
  fetchImpl: typeof fetch;
  now: () => number;
  heartbeatTtlMs: number;
  pollIntervalMs: number;
}): Promise<{ woke: boolean; triggered: boolean; node: NodeRecord | null; error?: string }> {
  const timeoutMs = params.wake.timeout_ms ?? DEFAULT_WAKE_TIMEOUT_MS;
  const acquired = await params.store.acquireWakeLock(params.nodeName, timeoutMs, params.now());
  let triggered = false;

  if (acquired) {
    if (params.wake.driver === "webhook") {
      try {
        const res = await params.fetchImpl(params.wake.url, {
          method: params.wake.method ?? "POST",
          headers: {
            "content-type": "application/json",
            ...(params.wake.headers ?? {}),
          },
          body:
            (params.wake.method ?? "POST") === "GET"
              ? undefined
              : params.wake.body ?? JSON.stringify({ node: params.nodeName, action: "wake" }),
          signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)),
        });
        triggered = res.ok;
        if (!res.ok) {
          await params.store.releaseWakeLock(params.nodeName);
          return {
            woke: false,
            triggered: false,
            node: await params.store.getNode(params.nodeName),
            error: `wake_webhook_status_${res.status}`,
          };
        }
      } catch (err) {
        await params.store.releaseWakeLock(params.nodeName);
        return {
          woke: false,
          triggered: false,
          node: await params.store.getNode(params.nodeName),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else {
      await params.store.releaseWakeLock(params.nodeName);
      return {
        woke: false,
        triggered: false,
        node: await params.store.getNode(params.nodeName),
        error: "command_wake_driver_not_supported_in_edge_gateway",
      };
    }
  }

  const deadline = params.now() + timeoutMs;
  while (params.now() < deadline) {
    const node = await params.store.getNode(params.nodeName);
    if (
      node &&
      node.status === "online" &&
      node.origin &&
      params.now() - node.lastHeartbeatMs <= params.heartbeatTtlMs &&
      node.degradedUntilMs <= params.now()
    ) {
      if (acquired) {
        await params.store.releaseWakeLock(params.nodeName);
      }
      return { woke: true, triggered, node };
    }
    await new Promise((resolve) => setTimeout(resolve, params.pollIntervalMs));
  }

  if (acquired) {
    await params.store.releaseWakeLock(params.nodeName);
  }
  return {
    woke: false,
    triggered,
    node: await params.store.getNode(params.nodeName),
    error: "wake_timeout",
  };
}
