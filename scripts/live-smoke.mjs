import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BizhawkServer } from "../dist/bizhawk.js";
import { handleToolCall } from "../dist/tools.js";

const DEFAULT_EMUHAWK = "C:\\Users\\cody\\Projects\\bizhawk-mcp\\EmuHawk.exe";
const DEFAULT_SNES_CORE = "BSNES";
const READY_DEADLINE_MS = 25_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const bridgeLua = path.resolve(__dirname, "..", "lua", "bridge.lua");

const emuhawkExe = process.env.BIZHAWK_EXE || DEFAULT_EMUHAWK;
const rom1 = process.env.BIZHAWK_TEST_ROM;
const rom2 = process.env.BIZHAWK_TEST_ROM_2;
const snesCore = process.env.BIZHAWK_SNES_CORE || DEFAULT_SNES_CORE;

if (!rom1 || !fs.existsSync(rom1)) {
  console.log(
    "live-smoke: SKIP — set BIZHAWK_TEST_ROM to an existing ROM path to run " +
      "(optional: BIZHAWK_EXE, BIZHAWK_TEST_ROM_2, BIZHAWK_SNES_CORE).",
  );
  process.exit(0);
}

if (!fs.existsSync(emuhawkExe)) {
  console.log(`live-smoke: SKIP — EmuHawk.exe not found at ${emuhawkExe}.`);
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

function generateConfig(baseCfgPath, finalCfgPath) {
  // A bare partial JSON --config hangs EmuHawk; generate a full default config first.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Start-Process -FilePath ${psQuote(emuhawkExe)} -ArgumentList ${psQuote(`--config=${baseCfgPath}`)} -PassThru`,
    "$deadline = [DateTime]::UtcNow.AddSeconds(15)",
    "while (-not $p.HasExited -and $p.MainWindowHandle -eq 0 -and [DateTime]::UtcNow -lt $deadline) {",
    "  Start-Sleep -Milliseconds 100",
    "  try { $p.Refresh() } catch {}",
    "}",
    "Start-Sleep -Milliseconds 1000",
    "if (-not $p.HasExited) {",
    "  [void]$p.CloseMainWindow()",
    "  if (-not $p.WaitForExit(5000)) {",
    "    try { $p.Kill() } catch {}",
    "    try { [void]$p.WaitForExit(2000) } catch {}",
    "  }",
    "}",
  ].join("; ");

  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (res.error) throw res.error;
  if (!fs.existsSync(baseCfgPath)) {
    throw new Error(
      `Failed to generate base BizHawk config at ${baseCfgPath} (exit ${res.status}): ${res.stderr || res.stdout}`,
    );
  }

  const raw = fs.readFileSync(baseCfgPath, "utf8").replace(/^\uFEFF/, "");
  const cfg = JSON.parse(raw);
  if (!cfg.PreferredCores || typeof cfg.PreferredCores !== "object") {
    cfg.PreferredCores = {};
  }
  cfg.PreferredCores.SNES = snesCore;
  fs.writeFileSync(finalCfgPath, JSON.stringify(cfg, null, 2), "utf8");
}

async function callToolJson(srv, name, args = {}) {
  const res = await handleToolCall(name, args, srv);
  const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
  return JSON.parse(text);
}

async function waitForReady(srv, child, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`EmuHawk exited prematurely with code ${child.exitCode}`);
    }
    if (!srv.isBridgeReady()) {
      await sleep(200);
      continue;
    }
    try {
      const info = await srv.call("get_info");
      if (info && typeof info === "object") return info;
    } catch (err) {
      lastErr = err;
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out waiting for BizHawk bridge after ${deadlineMs}ms` +
      (lastErr ? ` (last error: ${lastErr.message})` : ""),
  );
}

async function main() {
  const tag = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const baseCfgPath = path.join(os.tmpdir(), `bizhawk-smoke-base-${tag}.ini`);
  const finalCfgPath = path.join(os.tmpdir(), `bizhawk-smoke-cfg-${tag}.ini`);
  const tempFiles = [baseCfgPath, finalCfgPath];

  let srv = null;
  let child = null;

  try {
    console.log(`live-smoke: generating temp config (SNES core: ${snesCore})...`);
    generateConfig(baseCfgPath, finalCfgPath);

    srv = new BizhawkServer({ port: 0, host: "127.0.0.1", timeoutMs: 20_000 });
    await srv.start();
    const addr = srv.getAddress();
    assert.ok(addr && addr.port > 0, "expected ephemeral TCP port");

    console.log(`live-smoke: launching EmuHawk on 127.0.0.1:${addr.port} with ${rom1}...`);
    child = spawn(
      emuhawkExe,
      [
        `--config=${finalCfgPath}`,
        "--socket_ip=127.0.0.1",
        `--socket_port=${addr.port}`,
        `--lua=${bridgeLua}`,
        rom1,
      ],
      { stdio: "ignore" },
    );

    // 1. bizhawk_get_info / get_info
    const info = await waitForReady(srv, child, READY_DEADLINE_MS);
    assert.ok(typeof info.system_id === "string" && info.system_id.length > 0, "expected system_id");
    assert.equal(info.paused, true, "expected emulator to start paused");
    const infoText = (await handleToolCall("bizhawk_get_info", {}, srv)).content[0].text;
    assert.ok(infoText.includes(info.system_id), "bizhawk_get_info should include system_id");
    console.log(`live-smoke: [1/6] get_info OK (${info.system_id}, frame=${info.framecount}, paused=${info.paused})`);

    // 2. bizhawk_mem_state
    const saved = await callToolJson(srv, "bizhawk_mem_state", { action: "save", name: "smoke" });
    const savedFrame = typeof saved.frame === "number" ? saved.frame : (await srv.call("get_info")).framecount;
    await srv.call("frame_advance", { count: 5 });
    const loaded = await callToolJson(srv, "bizhawk_mem_state", { action: "load", name: "smoke" });
    const loadedFrame = typeof loaded.frame === "number" ? loaded.frame : (await srv.call("get_info")).framecount;
    assert.equal(loadedFrame, savedFrame, `expected frame restored to ${savedFrame}, got ${loadedFrame}`);
    await callToolJson(srv, "bizhawk_mem_state", { action: "delete", name: "smoke" });
    console.log(`live-smoke: [2/6] bizhawk_mem_state OK (restored frame ${loadedFrame})`);

    // 3. bizhawk_layers (SNES only)
    if (info.system_id === "SNES") {
      const gotLayers = await callToolJson(srv, "bizhawk_layers", { action: "get" });
      assert.equal(gotLayers.system, "SNES");
      const setOff = await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { bg1: false } });
      if (snesCore === "BSNES") {
        assert.equal(setOff.layers.bg1, false, "expected bg1 to be false on BSNES");
      } else if (setOff.warning) {
        console.log(`live-smoke: bizhawk_layers warning (${snesCore}): ${setOff.warning}`);
      }
      await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { bg1: true } });
      console.log("live-smoke: [3/6] bizhawk_layers OK");
    } else {
      console.log(`live-smoke: [3/6] bizhawk_layers SKIP (system_id=${info.system_id})`);
    }

    const domains = Array.isArray(info.memory_domains) ? info.memory_domains : [];

    // 4. bizhawk_scan_pattern
    const scanDomain = domains.includes("CARTROM")
      ? "CARTROM"
      : domains.includes("WRAM")
        ? "WRAM"
        : undefined;
    const sample = await srv.call("read_range", {
      address: 0,
      length: 4,
      ...(scanDomain ? { domain: scanDomain } : {}),
    });
    assert.ok(Array.isArray(sample) && sample.length === 4, "expected 4 bytes from read_range");
    const hex = (b) => b.toString(16).toUpperCase().padStart(2, "0");
    const pattern = `${hex(sample[0])} ?? ${hex(sample[2])} ${hex(sample[3])}`;
    const scanRes = await callToolJson(srv, "bizhawk_scan_pattern", {
      pattern,
      ...(scanDomain ? { domain: scanDomain } : {}),
      start: 0,
      length: 64,
    });
    assert.ok(
      Array.isArray(scanRes.addresses) && scanRes.addresses.includes(0),
      `expected pattern "${pattern}" in ${scanDomain ?? "current"} to match address 0`,
    );
    console.log(`live-smoke: [4/6] bizhawk_scan_pattern OK (${pattern} in ${scanDomain ?? "current"})`);

    // 5. bizhawk_wait_for
    const waitDomain = domains.includes("WRAM") ? "WRAM" : undefined;
    const v = await srv.call("read8", {
      address: 0,
      ...(waitDomain ? { domain: waitDomain } : {}),
    });
    const waitRes = await callToolJson(srv, "bizhawk_wait_for", {
      ...(waitDomain ? { domain: waitDomain } : {}),
      address: 0,
      op: "eq",
      value: v,
      max_frames: 5,
    });
    assert.equal(waitRes.matched, true, "expected immediate wait_for match");
    assert.equal(waitRes.frames_elapsed, 0, "expected frames_elapsed === 0");
    console.log(`live-smoke: [5/6] bizhawk_wait_for OK (value=${v}, frames_elapsed=0)`);

    // 6. bizhawk_load_rom (optional second ROM)
    if (rom2 && fs.existsSync(rom2)) {
      const loaded2 = await callToolJson(srv, "bizhawk_load_rom", { path: rom2 });
      assert.equal(loaded2.paused, true, "expected paused === true after bizhawk_load_rom");
      const listed = await callToolJson(srv, "bizhawk_mem_state", { action: "list" });
      assert.deepEqual(listed.states, [], "expected bizhawk_mem_state list to be empty after ROM load");
      console.log(`live-smoke: [6/6] bizhawk_load_rom OK (${rom2})`);
    } else {
      console.log("live-smoke: [6/6] bizhawk_load_rom SKIP (BIZHAWK_TEST_ROM_2 not set or missing)");
    }

    console.log("live-smoke: ALL PASSED");
  } finally {
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {}
    }
    if (srv) {
      try {
        await srv.stop();
      } catch {}
    }
    await sleep(500);
    for (const f of tempFiles) {
      try {
        fs.rmSync(f, { force: true });
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error("live-smoke: FAILED:", err);
  process.exitCode = 1;
});
