import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RunningReplica {
  stop: () => void;
}

export interface LitestreamRunner {
  restore(dbPath: string, replicaUrl: string): Promise<void>;
  startReplicate(dbPath: string, replicaUrl: string): RunningReplica;
}

export function createLitestreamRunner(binary = "litestream"): LitestreamRunner {
  return {
    async restore(dbPath: string, replicaUrl: string): Promise<void> {
      await execFileAsync(binary, ["restore", "-if-replica-exists", "-o", dbPath, replicaUrl]);
    },

    startReplicate(dbPath: string, replicaUrl: string): RunningReplica {
      const child: ChildProcess = spawn(binary, ["replicate", dbPath, replicaUrl], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const line = chunk.toString().trim();
        if (line) console.error(`[litestream] ${line}`);
      });

      return {
        stop: () => {
          if (!child.killed) {
            child.kill("SIGTERM");
          }
        },
      };
    },
  };
}

export const defaultLitestreamRunner = createLitestreamRunner();
