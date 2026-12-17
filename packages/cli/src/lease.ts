import type { LeaseResult } from "@weft/shared";

export interface LeaseManagerOptions {
  gatewayUrl: string;
  nodeName: string;
  token?: string;
  fetchImpl?: typeof fetch;
  renewIntervalMs?: number;
  now?: () => number;
}

interface ActiveLease {
  expiresAtMs: number;
  timer: ReturnType<typeof setInterval>;
}

/**
 * Manages single-writer leader leases with strict local fencing:
 * if renewal fails with 409 Conflict or local clock passes `expiresAtMs`,
 * `onLeaseLost` fires immediately so the agent stops the writable workload.
 */
export class LeaseManager {
  private readonly gatewayBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly active = new Map<string, ActiveLease>();

  constructor(private readonly options: LeaseManagerOptions) {
    this.gatewayBase = options.gatewayUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}),
    };
  }

  hasLease(appName: string): boolean {
    const entry = this.active.get(appName);
    return Boolean(entry && entry.expiresAtMs > this.now());
  }

  async tryAcquire(appName: string, ttlSec: number): Promise<LeaseResult> {
    const res = await this.fetchImpl(`${this.gatewayBase}/_weft/leases/acquire`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        appName,
        nodeName: this.options.nodeName,
        ttlSec,
      }),
      signal: AbortSignal.timeout(5_000),
    });

    if (res.status === 200 || res.status === 409) {
      return (await res.json()) as LeaseResult;
    }

    throw new Error(`Lease acquire failed for ${appName}: HTTP ${res.status}`);
  }

  startRenewal(
    appName: string,
    ttlSec: number,
    initialExpiresAtMs: number,
    onLeaseLost: (reason: string) => void | Promise<void>
  ): void {
    this.stopRenewal(appName);

    const intervalMs =
      this.options.renewIntervalMs ?? Math.max(1_000, Math.floor((ttlSec * 1000) / 3));

    const entry: ActiveLease = {
      expiresAtMs: initialExpiresAtMs,
      timer: setInterval(() => {
        void this.renewTick(appName, ttlSec, onLeaseLost);
      }, intervalMs),
    };
    this.active.set(appName, entry);
  }

  private async renewTick(
    appName: string,
    ttlSec: number,
    onLeaseLost: (reason: string) => void | Promise<void>
  ): Promise<void> {
    const entry = this.active.get(appName);
    if (!entry) return;

    try {
      const result = await this.tryAcquire(appName, ttlSec);
      if (result.acquired) {
        entry.expiresAtMs = result.expiresAtMs;
        return;
      }

      // 409 Conflict: another node holds the lease — fence immediately
      this.stopRenewal(appName);
      await onLeaseLost(`conflict_held_by_${result.holder ?? "unknown"}`);
    } catch (err) {
      // Network error: fence if lease has expired locally
      if (this.now() >= entry.expiresAtMs) {
        this.stopRenewal(appName);
        await onLeaseLost(
          `expired_during_partition:${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  stopRenewal(appName: string): void {
    const entry = this.active.get(appName);
    if (entry) {
      clearInterval(entry.timer);
      this.active.delete(appName);
    }
  }

  async release(appName: string): Promise<void> {
    this.stopRenewal(appName);
    try {
      await this.fetchImpl(`${this.gatewayBase}/_weft/leases/release`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ appName, nodeName: this.options.nodeName }),
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Best-effort release; TTL expiration guarantees eventual release
    }
  }

  async stopAll(): Promise<void> {
    const apps = Array.from(this.active.keys());
    await Promise.all(apps.map((appName) => this.release(appName)));
  }
}
