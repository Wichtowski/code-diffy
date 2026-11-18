import { createServer } from "node:http";
import { diffyPaths, loadOrgConfig } from "@diffy/core";
import { createSqliteStore } from "@diffy/store-sqlite";
import { createDashboardHandler } from "./index.ts";

// Standalone dashboard (the webhook server also serves it at /). Same DB and workdir as the server.
const paths = diffyPaths(process.env);
const store = createSqliteStore(paths.dbPath);
const handle = createDashboardHandler({ store, config: loadOrgConfig(process.env).config, workdir: paths.workdir });
const port = Number(process.env.DASHBOARD_PORT ?? 3001);
createServer((req, res) => {
  void handle(req, res).then((handled) => {
    if (!handled) res.writeHead(404).end();
  });
}).listen(port, "127.0.0.1", () => console.log(`dashboard on http://localhost:${port}`));
