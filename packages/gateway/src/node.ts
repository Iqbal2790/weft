import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { parseWeftManifest } from "@weft/shared";
import { createGatewayApp } from "./app.js";
import { MemoryStateStore } from "./store/memory.js";
import { SqliteStateStore } from "./store/sqlite.js";

async function main() {
  const port = Number(process.env.PORT ?? 8787);
  const sqlitePath = process.env.WEFT_SQLITE_PATH;
  const store = sqlitePath ? new SqliteStateStore(sqlitePath) : new MemoryStateStore();

  if (sqlitePath) {
    console.log(`[weft-gateway] using SQLite state store at ${sqlitePath}`);
  }

  if (process.env.WEFT_MANIFEST) {
    const raw = readFileSync(process.env.WEFT_MANIFEST, "utf8");
    const { apps } = parseWeftManifest(raw, process.env);
    for (const appCfg of apps) {
      await store.upsertApp(appCfg);
    }
    console.log(`[weft-gateway] loaded ${apps.length} app(s) from ${process.env.WEFT_MANIFEST}`);
  }

  const app = createGatewayApp({
    store,
    adminToken: process.env.WEFT_ADMIN_TOKEN,
    nodeToken: process.env.WEFT_NODE_TOKEN,
  });

  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`[weft-gateway] listening on http://0.0.0.0:${info.port}`);
  });
}

main().catch((err) => {
  console.error("[weft-gateway] fatal:", err);
  process.exit(1);
});
