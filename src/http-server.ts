import http from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Server } from "@modelcontextprotocol/server";
import { registerTools, type BizhawkClient, type ToolOptions } from "./tools.js";

export interface HttpBizhawkClient extends BizhawkClient {
  isConnected(): boolean;
  isBridgeReady(): boolean;
}

export interface HttpMcpServerOptions {
  host: string;
  port: number;
  bh: HttpBizhawkClient;
  toolOpts: ToolOptions;
  version?: string;
}

export interface HttpMcpServerHandle {
  server: http.Server;
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendJsonRpcInternalError(res: http.ServerResponse, err: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, {
    jsonrpc: "2.0",
    error: { code: -32603, message },
    id: null,
  });
}

export async function startHttpMcpServer(opts: HttpMcpServerOptions): Promise<HttpMcpServerHandle> {
  const { host, port, bh, toolOpts, version = "0.1.0" } = opts;

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const method = req.method?.toUpperCase() ?? "GET";

    if (pathname === "/health" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        connected: bh.isConnected(),
        bridge_ready: bh.isBridgeReady(),
        launcher: toolOpts.launcher?.status() ?? null,
      });
      return;
    }

    if (pathname === "/mcp") {
      if (method === "GET" || method === "DELETE") {
        sendJson(res, 405, { error: "Method not allowed in stateless HTTP mode" });
        return;
      }

      if (method === "POST") {
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const mcpServer = new Server(
          { name: "mcp-bizhawk", version },
          { capabilities: { tools: {} } },
        );
        registerTools(mcpServer, bh, toolOpts);

        let closed = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          void transport.close().catch(() => {});
          void mcpServer.close().catch(() => {});
        };
        res.on("close", cleanup);

        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res);
        } catch (err) {
          cleanup();
          sendJsonRpcInternalError(res, err);
        }
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  };

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      sendJsonRpcInternalError(res, err);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("HTTP server did not bind to a TCP address");
  }

  const boundHost = addr.address;
  const boundPort = addr.port;
  const urlHost = boundHost.includes(":") ? `[${boundHost}]` : boundHost;
  const url = `http://${urlHost}:${boundPort}/mcp`;

  return {
    server,
    url,
    host: boundHost,
    port: boundPort,
    close(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      });
    },
  };
}
