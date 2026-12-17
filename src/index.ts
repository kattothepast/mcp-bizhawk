#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BizhawkServer } from "./bizhawk.js";
import { BizhawkLauncher } from "./launcher.js";
import { defaultSymbols } from "./symbols.js";
import { registerTools } from "./tools.js";

const HOST = process.env.BIZHAWK_HOST ?? "127.0.0.1";
const PORT = parseInt(process.env.BIZHAWK_PORT ?? "8766", 10);
const SYMBOLS_PATH = process.env.BIZHAWK_SYMBOLS;

async function main() {
  if (SYMBOLS_PATH) {
    try {
      const res = defaultSymbols.loadFile(SYMBOLS_PATH);
      process.stderr.write(`[mcp-bizhawk] loaded ${res.count} symbols from ${res.path}\n`);
    } catch (err) {
      process.stderr.write(`[mcp-bizhawk] warning: failed to load BIZHAWK_SYMBOLS (${SYMBOLS_PATH}): ${(err as Error).message}\n`);
    }
  }
  const bh = new BizhawkServer({ host: HOST, port: PORT });

  // Start the TCP listener immediately. Tool calls will queue up until BizHawk
  // connects (via lua/bridge.lua loaded in BizHawk's Lua Console + the
  // socket server IP/port configured to point here).
  try {
    await bh.start();
    process.stderr.write(
      `[mcp-bizhawk] ${bh.describeTarget()}; waiting for BizHawk to connect...\n` +
      `             1. In BizHawk: Settings > Customize > External Tools (or use --socket_ip / --socket_port flags)\n` +
      `             2. Set socket server target to ${HOST}:${PORT}\n` +
      `             3. Tools > Lua Console > Open Script > select lua/bridge.lua from this repo\n`,
    );
  } catch (err) {
    process.stderr.write(`[mcp-bizhawk] FATAL: could not bind ${HOST}:${PORT}: ${err}\n`);
    process.exit(1);
  }

  const launcher = new BizhawkLauncher();
  const luaPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "lua",
    "bridge.lua",
  );

  const server = new Server(
    { name: "mcp-bizhawk", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  registerTools(server, bh, { launcher, luaPath });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[mcp-bizhawk] MCP server ready (stdio)\n");

  // Clean shutdown when the MCP client (Claude Code, Claude Desktop, etc.)
  // disconnects. Without this, the TCP listener for bridge.lua keeps the
  // event loop alive after stdin closes — leaving an orphan process bound
  // to the port. Every subsequent MCP-client restart would then fail with
  // EADDRINUSE until the orphan is manually killed.
  const shutdown = (reason: string) => {
    process.stderr.write(`[mcp-bizhawk] shutting down (${reason})\n`);
    launcher.stop();
    bh.stop();
    process.exit(0);
  };
  process.stdin.on("end",   () => shutdown("stdin closed"));
  process.stdin.on("close", () => shutdown("stdin closed"));
  process.on("SIGINT",  () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  process.stderr.write(`[mcp-bizhawk] fatal: ${err}\n`);
  process.exit(1);
});
