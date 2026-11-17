import { createServer } from "node:http";
import { defaultConfig } from "@diffy/core";
import { createSqliteStore } from "@diffy/store-sqlite";
import { createDashboardHandler } from "./index.ts";

// Standalone dashboard (the webhook server also serves it at /).
const store = createSqliteStore(process.env.DIFFY_DB_PATH ?? "./.diffy/diffy.db");
const handle = createDashboardHandler({ store, config: defaultConfig(process.env), workdir: process.env.DIFFY_WORKDIR ?? "./.diffy/work" });
const port = Number(process.env.DASHBOARD_PORT ?? 3001);
createServer(async (req, res) => {
  if (!(await handle(req, res))) res.writeHead(404).end();
}).listen(port, () => console.log(`dashboard on http://localhost:${port}`));
