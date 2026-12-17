#!/usr/bin/env node
import {
  cmdDeploy,
  cmdInit,
  cmdJoin,
  cmdReleases,
  cmdRollback,
  cmdStatus,
  cmdWake,
} from "./commands.js";

const HELP = `weft — Multi-host failover & wake-on-demand CLI

Usage:
  weft init [--file weft.yaml] [--force]
  weft join --gateway <url> --name <node> [--port <port> | --origin <url>] [--tunnel-driver cloudflared|command|direct] [--tunnel-cmd <cmd>] [--priority <n>] [--token <tok>] [--docker]
  weft deploy [--file weft.yaml] [--gateway <url>] [--token <tok>]
  weft releases <app> [--gateway <url>] [--token <tok>]
  weft rollback <app> [--revision <n>] [--gateway <url>] [--token <tok>]
  weft status [--gateway <url>] [--token <tok>]
  weft wake <node> [--gateway <url>] [--token <tok>]
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help") {
    console.log(HELP);
    return;
  }

  switch (command) {
    case "init":
      await cmdInit(rest);
      break;
    case "join":
      await cmdJoin(rest);
      break;
    case "deploy":
      await cmdDeploy(rest);
      break;
    case "releases":
      await cmdReleases(rest);
      break;
    case "rollback":
      await cmdRollback(rest);
      break;
    case "status":
      await cmdStatus(rest);
      break;
    case "wake":
      await cmdWake(rest);
      break;
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
