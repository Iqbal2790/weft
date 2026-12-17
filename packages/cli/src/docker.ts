import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ReconcileTarget {
  appName: string;
  image: string;
  port: number;
  healthcheck?: string;
}

/**
 * Pulls the target OCI image, swaps the local container `weft-<appName>`,
 * and waits for the local HTTP healthcheck (if configured) before returning.
 */
export async function reconcileDockerApp(target: ReconcileTarget): Promise<void> {
  const containerName = `weft-${target.appName.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;

  await execFileAsync("docker", ["pull", target.image]);

  try {
    await execFileAsync("docker", ["rm", "-f", containerName]);
  } catch {
    // Container did not exist yet
  }

  await execFileAsync("docker", [
    "run",
    "-d",
    "--name",
    containerName,
    "--restart",
    "unless-stopped",
    "-p",
    `127.0.0.1:${target.port}:${target.port}`,
    target.image,
  ]);

  if (target.healthcheck) {
    const path = target.healthcheck.startsWith("/") ? target.healthcheck : `/${target.healthcheck}`;
    const url = `http://127.0.0.1:${target.port}${path}`;
    await waitForLocalHealth(url, 30_000);
  }
}

export async function stopDockerApp(appName: string): Promise<void> {
  const containerName = `weft-${appName.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
  try {
    await execFileAsync("docker", ["rm", "-f", containerName]);
  } catch {
    // Container already stopped or removed
  }
}

async function waitForLocalHealth(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Local healthcheck failed for ${url}: ${lastError}`);
}
