#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { BizhawkServer } from "./bizhawk.js";
import { startHttpMcpServer, type HttpMcpServerHandle } from "./http-server.js";
import { BizhawkLauncher } from "./launcher.js";
import { defaultSymbols } from "./symbols.js";
import { registerTools } from "./tools.js";

const HOST = process.env.BIZHAWK_HOST ?? "127.0.0.1";
const PORT = parseInt(process.env.BIZHAWK_PORT ?? "8766", 10);
const SYMBOLS_PATH = process.env.BIZHAWK_SYMBOLS;
const DEFAULT_HTTP_HOST = "127.0.0.1";
const DEFAULT_HTTP_PORT = 8767;

interface HttpConfig {
  enabled: boolean;
  host: string;
  port: number;
}

function parseHttpPort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid HTTP port "${raw}": must be an integer in 0..65535`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid HTTP port "${raw}": must be an integer in 0..65535`);
  }
  return port;
}

function parseHttpConfig(argv: string[], env: NodeJS.ProcessEnv): HttpConfig {
  let enabled = false;
  let host = env.BIZHAWK_HTTP_HOST && env.BIZHAWK_HTTP_HOST.length > 0
    ? env.BIZHAWK_HTTP_HOST
    : DEFAULT_HTTP_HOST;
  let portRaw: string | undefined;

  if (env.BIZHAWK_HTTP_PORT !== undefined && env.BIZHAWK_HTTP_PORT !== "") {
    enabled = true;
    portRaw = env.BIZHAWK_HTTP_PORT;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--http") {
      enabled = true;
    } else if (arg === "--http-port") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("Missing value for --http-port");
      }
      enabled = true;
      portRaw = next;
    } else if (arg.startsWith("--http-port=")) {
      enabled = true;
      portRaw = arg.slice("--http-port=".length);
    } else if (arg === "--http-host") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("Missing value for --http-host");
      }
      host = next;
    } else if (arg.startsWith("--http-host=")) {
      host = arg.slice("--http-host=".length);
    }
  }

  const port = portRaw !== undefined ? parseHttpPort(portRaw) : DEFAULT_HTTP_PORT;
  return { enabled, host, port };
}

async function main() {
  let httpConfig: HttpConfig;
  try {
    httpConfig = parseHttpConfig(process.argv.slice(2), process.env);
  } catch (err) {
    process.stderr.write(`[mcp-bizhawk] FATAL: ${(err as Error).message}\n`);
    process.exit(1);
  }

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
    const bound = bh.getAddress();
    const displayHost = bound?.host ?? HOST;
    const displayPort = bound?.port ?? PORT;
    process.stderr.write(
      `[mcp-bizhawk] ${bh.describeTarget()}; waiting for BizHawk to connect...\n` +
      `             1. In BizHawk: Settings > Customize > External Tools (or use --socket_ip / --socket_port flags)\n` +
      `             2. Set socket server target to ${displayHost}:${displayPort}\n` +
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
  const toolOpts = { launcher, luaPath };

  let httpServer: HttpMcpServerHandle | null = null;
  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[mcp-bizhawk] shutting down (${reason})\n`);
    if (httpServer) {
      try {
        await httpServer.close();
      } catch {
        // Ignore HTTP close errors during shutdown.
      }
    }
    await launcher.stop();
    bh.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  if (httpConfig.enabled) {
    try {
      httpServer = await startHttpMcpServer({
        host: httpConfig.host,
        port: httpConfig.port,
        bh,
        toolOpts,
      });
    } catch (err) {
      process.stderr.write(`[mcp-bizhawk] FATAL: could not bind HTTP ${httpConfig.host}:${httpConfig.port}: ${err}\n`);
      await launcher.stop();
      bh.stop();
      process.exit(1);
    }
    process.stderr.write(`[mcp-bizhawk] MCP server ready (http): ${httpServer.url}\n`);
    return;
  }

  const server = new Server(
    { name: "mcp-bizhawk", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  registerTools(server, bh, toolOpts);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[mcp-bizhawk] MCP server ready (stdio)\n");

  // Clean shutdown when the MCP client (Claude Code, Claude Desktop, etc.)
  // disconnects. Without this, the TCP listener for bridge.lua keeps the
  // event loop alive after stdin closes — leaving an orphan process bound
  // to the port. Every subsequent MCP-client restart would then fail with
  // EADDRINUSE until the orphan is manually killed.
  process.stdin.on("end", () => {
    void shutdown("stdin closed");
  });
  process.stdin.on("close", () => {
    void shutdown("stdin closed");
  });
}

main().catch((err) => {
  process.stderr.write(`[mcp-bizhawk] fatal: ${err}\n`);
  process.exit(1);
});
