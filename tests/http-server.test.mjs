import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { startHttpMcpServer } from "../dist/http-server.js";

function makeMockBizhawk() {
  let systemId = null;
  let connected = false;
  let bridgeReady = false;
  const calls = [];
  return {
    calls,
    setConnected(v) { connected = v; },
    setBridgeReady(v) { bridgeReady = v; },
    isConnected() { return connected; },
    isBridgeReady() { return bridgeReady; },
    getAddress() { return { host: "127.0.0.1", port: 8766 }; },
    getSystemId() { return systemId; },
    setSystemId(id) { systemId = id; },
    async call(method, params) {
      calls.push({ method, params });
      if (method === "ping") return { pong: true };
      return {};
    },
  };
}

function makeMockLauncher() {
  let state = {
    running: false,
    pid: null,
    rom: null,
    exe: null,
    cores: null,
    hidden: true,
  };
  let startCount = 0;
  let nextPid = 4000;
  return {
    get startCount() { return startCount; },
    status() {
      return { ...state };
    },
    start(opts) {
      if (state.running) {
        throw new Error(`already running (pid ${state.pid})`);
      }
      startCount += 1;
      state = {
        running: true,
        pid: ++nextPid,
        rom: opts.rom,
        exe: opts.exe ?? "EmuHawk.exe",
        cores: opts.cores ?? null,
        hidden: opts.visible !== true,
      };
      return { ...state };
    },
    async restart(opts) {
      await this.stop();
      return this.start(opts);
    },
    async stop() {
      state = {
        running: false,
        pid: null,
        rom: null,
        exe: null,
        cores: null,
        hidden: true,
      };
      return { ...state };
    },
  };
}

async function postMcp(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // leave null if non-JSON
  }
  return { status: res.status, headers: res.headers, text, json };
}

test("startHttpMcpServer routes health, 405, and 404", async (t) => {
  const bh = makeMockBizhawk();
  const launcher = makeMockLauncher();
  const srv = await startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    bh,
    toolOpts: { launcher },
  });
  t.after(() => srv.close());

  const base = `http://${srv.host}:${srv.port}`;

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.connected, false);
  assert.equal(healthJson.bridge_ready, false);
  assert.equal(healthJson.launcher.running, false);

  bh.setConnected(true);
  bh.setBridgeReady(true);
  const health2 = await (await fetch(`${base}/health`)).json();
  assert.equal(health2.connected, true);
  assert.equal(health2.bridge_ready, true);

  const getMcp = await fetch(srv.url, { method: "GET" });
  assert.equal(getMcp.status, 405);
  const getMcpJson = await getMcp.json();
  assert.match(getMcpJson.error, /stateless/i);

  const delMcp = await fetch(srv.url, { method: "DELETE" });
  assert.equal(delMcp.status, 405);

  const notFound = await fetch(`${base}/unknown`);
  assert.equal(notFound.status, 404);
  const notFoundJson = await notFound.json();
  assert.match(notFoundJson.error, /not found/i);
});

test("startHttpMcpServer handles stateless MCP calls and shares launcher state with reuse", async (t) => {
  const bh = makeMockBizhawk();
  const launcher = makeMockLauncher();
  const srv = await startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    bh,
    toolOpts: { launcher },
  });
  t.after(() => srv.close());

  // 1. initialize
  const initRes = await postMcp(srv.url, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });
  assert.equal(initRes.status, 200, initRes.text);
  assert.equal(initRes.json?.result?.serverInfo?.name, "mcp-bizhawk");

  // 2. tools/list
  const listRes = await postMcp(srv.url, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.equal(listRes.status, 200, listRes.text);
  const tools = listRes.json?.result?.tools;
  assert.ok(Array.isArray(tools) && tools.length > 0);
  const launchTool = tools.find((x) => x.name === "bizhawk_launch");
  assert.ok(launchTool, "bizhawk_launch should be registered");
  assert.equal(launchTool.inputSchema.properties.reuse.type, "boolean");

  // 3. First stateless tools/call: start
  const romA = path.resolve("roms", "game-a.sfc");
  const startRes = await postMcp(srv.url, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "bizhawk_launch",
      arguments: { action: "start", rom: romA, wait_ready: true },
    },
  });
  assert.equal(startRes.status, 200, startRes.text);
  const started = JSON.parse(startRes.json.result.content[0].text);
  assert.equal(started.running, true);
  assert.equal(started.ready, true);
  assert.equal(started.reused, undefined);
  assert.equal(launcher.startCount, 1);

  // 4. Second stateless tools/call: start with reuse: true (same ROM, different casing on win32)
  const romAAlt = process.platform === "win32" ? romA.toUpperCase() : romA;
  const reuseRes = await postMcp(srv.url, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "bizhawk_launch",
      arguments: { action: "start", rom: romAAlt, reuse: true, wait_ready: true },
    },
  });
  assert.equal(reuseRes.status, 200, reuseRes.text);
  const reused = JSON.parse(reuseRes.json.result.content[0].text);
  assert.equal(reused.running, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.ready, true);
  assert.equal(reused.pid, started.pid);
  assert.equal(launcher.startCount, 1);

  // 5. status sees the same shared launcher
  const statusRes = await postMcp(srv.url, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "bizhawk_launch",
      arguments: { action: "status" },
    },
  });
  assert.equal(statusRes.status, 200, statusRes.text);
  const status = JSON.parse(statusRes.json.result.content[0].text);
  assert.equal(status.running, true);
  assert.equal(status.pid, started.pid);

  // 6. reuse: true with a different ROM rejects clearly
  const romB = path.resolve("roms", "game-b.sfc");
  const diffRes = await postMcp(srv.url, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "bizhawk_launch",
      arguments: { action: "start", rom: romB, reuse: true },
    },
  });
  assert.equal(diffRes.status, 200, diffRes.text);
  const errMsg = diffRes.json?.error?.message ?? diffRes.json?.result?.content?.[0]?.text ?? "";
  assert.ok(diffRes.json?.error || diffRes.json?.result?.isError, `expected error, got: ${diffRes.text}`);
  assert.ok(errMsg.includes(romA), `expected error to mention ${romA}, got: ${errMsg}`);
  assert.match(errMsg, /bizhawk_load_rom/);
  assert.match(errMsg, /restart/);
  assert.equal(launcher.startCount, 1);
});
