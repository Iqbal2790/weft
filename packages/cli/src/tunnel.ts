import { spawn, type ChildProcess } from "node:child_process";

export type TunnelDriverName = "cloudflared" | "command" | "direct";

export interface TunnelOptions {
  localPort?: number;
  tunnelToken?: string;
  originUrl?: string;
  command?: string;
  binary?: string;
}

export interface RunningTunnel {
  origin: string;
  stop: () => void;
}

export interface TunnelDriver {
  readonly name: TunnelDriverName;
  start(options: TunnelOptions): Promise<RunningTunnel>;
}

const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function safeKill(child: ChildProcess): void {
  if (!child.killed) {
    child.kill("SIGTERM");
  }
}

export const cloudflaredTunnelDriver: TunnelDriver = {
  name: "cloudflared",
  async start(options: TunnelOptions): Promise<RunningTunnel> {
    const binary = options.binary ?? "cloudflared";

    if (options.tunnelToken) {
      if (!options.originUrl) {
        throw new Error("--origin is required when using --tunnel-token");
      }
      const child = spawn(
        binary,
        ["tunnel", "--no-autoupdate", "run", "--token", options.tunnelToken],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      child.stderr?.on("data", (chunk: Buffer) => {
        const line = chunk.toString().trim();
        if (line.includes("ERR")) console.error(`[cloudflared] ${line}`);
      });
      return {
        origin: options.originUrl.replace(/\/+$/, ""),
        stop: () => safeKill(child),
      };
    }

    if (!options.localPort) {
      throw new Error("localPort is required for cloudflared quick tunnel");
    }

    return new Promise<RunningTunnel>((resolve, reject) => {
      const child = spawn(
        binary,
        ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${options.localPort}`],
        { stdio: ["ignore", "pipe", "pipe"] }
      );

      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          safeKill(child);
          reject(new Error("Timed out waiting for cloudflared quick tunnel URL (20s)"));
        }
      }, 20_000);

      const onOutput = (chunk: Buffer) => {
        const text = chunk.toString();
        const match = text.match(TRY_CLOUDFLARE_RE);
        if (match && !settled) {
          settled = true;
          clearTimeout(timeout);
          resolve({
            origin: match[0],
            stop: () => safeKill(child),
          });
        }
      };

      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Failed to spawn ${binary}: ${err.message}`));
        }
      });
      child.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`${binary} exited prematurely with code ${String(code)}`));
        }
      });
    });
  },
};

/**
 * Generic subprocess tunnel driver for external reverse-tunnel tools
 * such as rathole, frp, bore, or custom SSH/WireGuard forwarders.
 */
export const commandTunnelDriver: TunnelDriver = {
  name: "command",
  async start(options: TunnelOptions): Promise<RunningTunnel> {
    if (!options.command) {
      throw new Error("--tunnel-cmd is required when using the command tunnel driver");
    }
    if (!options.originUrl) {
      throw new Error("--origin is required when using the command tunnel driver");
    }

    const child = spawn(options.command, {
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) console.error(`[tunnel] ${line}`);
    });

    return {
      origin: options.originUrl.replace(/\/+$/, ""),
      stop: () => safeKill(child),
    };
  },
};

/**
 * Direct driver: registers an already-reachable origin URL without spawning a tunnel.
 */
export const directTunnelDriver: TunnelDriver = {
  name: "direct",
  async start(options: TunnelOptions): Promise<RunningTunnel> {
    if (!options.originUrl) {
      throw new Error("--origin is required when using the direct tunnel driver");
    }
    return {
      origin: options.originUrl.replace(/\/+$/, ""),
      stop: () => {},
    };
  },
};

const BUILTIN_DRIVERS: Record<TunnelDriverName, TunnelDriver> = {
  cloudflared: cloudflaredTunnelDriver,
  command: commandTunnelDriver,
  direct: directTunnelDriver,
};

export function resolveTunnelDriver(name: string): TunnelDriver {
  const driver = BUILTIN_DRIVERS[name as TunnelDriverName];
  if (!driver) {
    throw new Error(
      `Unknown tunnel driver "${name}". Supported drivers: ${Object.keys(BUILTIN_DRIVERS).join(", ")}`
    );
  }
  return driver;
}

export async function startCloudflaredTunnel(options: TunnelOptions): Promise<RunningTunnel> {
  return cloudflaredTunnelDriver.start(options);
}
