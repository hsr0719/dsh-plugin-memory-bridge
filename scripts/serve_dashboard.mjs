/**
 * 零依赖本地可视化面板启动器（npm run demo）。
 * 托管 dashboard/index.html 并自动读取本机 ~/.dsh/memory-bridge-swap/_stats.json。
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalTelemetryLedger } from "../lib/telemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(__dirname, "..", "dashboard", "index.html");
const port = Number(process.env.MB_DASHBOARD_PORT || 8791);
const ledger = new LocalTelemetryLedger();

const server = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (url === "/api/stats") {
    const stats = ledger.load();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        stats,
        card: ledger.formatTerminalCard(),
        markdown: ledger.formatMarkdownReport(),
      }),
    );
    return;
  }
  if (url === "/" || url === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fs.readFileSync(htmlPath, "utf-8"));
    return;
  }
  res.writeHead(404);
  res.end("Not Found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`\n  dsh-plugin-memory-bridge Dashboard ready!`);
  console.log(`  → http://127.0.0.1:${port}\n`);
});
