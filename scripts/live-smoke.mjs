import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BizhawkServer } from "../dist/bizhawk.js";
import { DEFAULT_EMUHAWK_EXE, generateBizhawkConfig } from "../dist/launcher.js";
import { handleToolCall } from "../dist/tools.js";

const DEFAULT_SNES_CORE = "BSNES";
const READY_DEADLINE_MS = 25_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const bridgeLua = path.resolve(__dirname, "..", "lua", "bridge.lua");

const emuhawkExe = process.env.BIZHAWK_EXE || DEFAULT_EMUHAWK_EXE;
const rom1 = process.env.BIZHAWK_TEST_ROM;
const rom2 = process.env.BIZHAWK_TEST_ROM_2;
const nesRom = process.env.BIZHAWK_TEST_NES_ROM;
const snesCore = process.env.BIZHAWK_SNES_CORE || DEFAULT_SNES_CORE;

if (!rom1 || !fs.existsSync(rom1)) {
  console.log(
    "live-smoke: SKIP — set BIZHAWK_TEST_ROM to an existing ROM path to run " +
      "(optional: BIZHAWK_EXE, BIZHAWK_TEST_ROM_2, BIZHAWK_SNES_CORE, BIZHAWK_TEST_NES_ROM).",
  );
  process.exit(0);
}

if (!fs.existsSync(emuhawkExe)) {
  console.log(`live-smoke: SKIP — EmuHawk.exe not found at ${emuhawkExe}.`);
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callToolJson(srv, name, args = {}) {
  const res = await handleToolCall(name, args, srv);
  const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
  if (res.isError) {
    throw new Error(`${name} returned error: ${text}`);
  }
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

async function withSession({ label, rom, cores }, fn) {
  const tag = `${label}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const baseCfgPath = path.join(os.tmpdir(), `bizhawk-smoke-base-${tag}.ini`);
  const finalCfgPath = path.join(os.tmpdir(), `bizhawk-smoke-cfg-${tag}.ini`);
  const tempFiles = [baseCfgPath, finalCfgPath];

  let srv = null;
  let child = null;

  try {
    const coreDesc = Object.entries(cores)
      .map(([sys, core]) => `${sys}=${core}`)
      .join(", ");
    console.log(`live-smoke: [${label}] generating temp config (${coreDesc})...`);
    generateBizhawkConfig({
      exe: emuhawkExe,
      baseCfgPath,
      finalCfgPath,
      cores,
    });

    srv = new BizhawkServer({ port: 0, host: "127.0.0.1", timeoutMs: 20_000 });
    await srv.start();
    const addr = srv.getAddress();
    assert.ok(addr && addr.port > 0, "expected ephemeral TCP port");

    console.log(`live-smoke: [${label}] launching EmuHawk on 127.0.0.1:${addr.port} with ${rom}...`);
    child = spawn(
      emuhawkExe,
      [
        `--config=${finalCfgPath}`,
        "--socket_ip=127.0.0.1",
        `--socket_port=${addr.port}`,
        `--lua=${bridgeLua}`,
        rom,
      ],
      { stdio: "ignore" },
    );

    const info = await waitForReady(srv, child, READY_DEADLINE_MS);
    await fn(srv, info);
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

async function runSnesPass() {
  await withSession({ label: "SNES", rom: rom1, cores: { SNES: snesCore } }, async (srv, info) => {
    // 1. bizhawk_get_info / get_info
    assert.ok(typeof info.system_id === "string" && info.system_id.length > 0, "expected system_id");
    assert.equal(info.paused, true, "expected emulator to start paused");
    const infoText = (await handleToolCall("bizhawk_get_info", {}, srv)).content[0].text;
    assert.ok(infoText.includes(info.system_id), "bizhawk_get_info should include system_id");
    if (info.bizhawk_version !== undefined && info.bizhawk_version !== null) {
      assert.ok(
        typeof info.bizhawk_version === "string" && info.bizhawk_version.length > 0,
        "expected non-empty string bizhawk_version",
      );
      assert.ok(
        infoText.includes(info.bizhawk_version),
        "bizhawk_get_info should include bizhawk_version when present",
      );
    }
    console.log(
      `live-smoke: [1/9] get_info OK (${info.system_id}, frame=${info.framecount}, paused=${info.paused}, version=${info.bizhawk_version ?? "unknown"})`,
    );

    // 2. bizhawk_mem_state
    const saved = await callToolJson(srv, "bizhawk_mem_state", { action: "save", name: "smoke" });
    const savedFrame = typeof saved.frame === "number" ? saved.frame : (await srv.call("get_info")).framecount;
    await srv.call("frame_advance", { count: 5 });
    const loaded = await callToolJson(srv, "bizhawk_mem_state", { action: "load", name: "smoke" });
    const loadedFrame = typeof loaded.frame === "number" ? loaded.frame : (await srv.call("get_info")).framecount;
    assert.equal(loadedFrame, savedFrame, `expected frame restored to ${savedFrame}, got ${loadedFrame}`);
    await callToolJson(srv, "bizhawk_mem_state", { action: "delete", name: "smoke" });
    console.log(`live-smoke: [2/9] bizhawk_mem_state OK (restored frame ${loadedFrame})`);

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
      console.log("live-smoke: [3/9] bizhawk_layers OK");
    } else {
      console.log(`live-smoke: [3/9] bizhawk_layers SKIP (system_id=${info.system_id})`);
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
    console.log(`live-smoke: [4/9] bizhawk_scan_pattern OK (${pattern} in ${scanDomain ?? "current"})`);

    // 5. bizhawk_wait_for immediate match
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
    console.log(`live-smoke: [5/9] bizhawk_wait_for OK (value=${v}, frames_elapsed=0)`);

    // 6. bizhawk_wait_for multi-frame timeout
    const timeoutRes = await callToolJson(srv, "bizhawk_wait_for", {
      ...(waitDomain ? { domain: waitDomain } : {}),
      address: 0,
      width: "u8",
      op: "eq",
      value: 0x100,
      max_frames: 3,
    });
    assert.equal(timeoutRes.matched, false, "expected wait_for timeout (matched === false)");
    assert.equal(timeoutRes.reason, "timeout", "expected wait_for reason === 'timeout'");
    assert.equal(timeoutRes.frames_elapsed, 3, "expected wait_for frames_elapsed === 3");
    console.log(
      `live-smoke: [6/9] bizhawk_wait_for timeout OK (reason=${timeoutRes.reason}, frames_elapsed=${timeoutRes.frames_elapsed})`,
    );

    // 7. bizhawk_speed
    const speed = await callToolJson(srv, "bizhawk_speed", { action: "get" });
    assert.ok(
      typeof speed.isturbo === "boolean" || speed.isturbo === null,
      `expected isturbo to be boolean or null, got ${typeof speed.isturbo} (${speed.isturbo})`,
    );
    await callToolJson(srv, "bizhawk_speed", { action: "set", percent: 200 });
    await callToolJson(srv, "bizhawk_speed", { action: "set", percent: 100 });
    console.log(
      `live-smoke: [7/9] bizhawk_speed OK (isturbo=${speed.isturbo}, approx_framerate=${speed.approx_framerate}, set 200->100)`,
    );

    // 8. bizhawk_movie
    const movie = await callToolJson(srv, "bizhawk_movie", { action: "status" });
    assert.equal(movie.loaded, false, "expected movie.loaded === false");
    console.log(`live-smoke: [8/9] bizhawk_movie OK (loaded=${movie.loaded})`);

    // 9. bizhawk_load_rom (optional second ROM)
    if (rom2 && fs.existsSync(rom2)) {
      const loaded2 = await callToolJson(srv, "bizhawk_load_rom", { path: rom2 });
      assert.equal(loaded2.paused, true, "expected paused === true after bizhawk_load_rom");
      const listed = await callToolJson(srv, "bizhawk_mem_state", { action: "list" });
      assert.deepEqual(listed.states, [], "expected bizhawk_mem_state list to be empty after ROM load");
      console.log(`live-smoke: [9/9] bizhawk_load_rom OK (${rom2})`);
    } else {
      console.log("live-smoke: [9/9] bizhawk_load_rom SKIP (BIZHAWK_TEST_ROM_2 not set or missing)");
    }
  });
}

async function runNesPass() {
  if (!nesRom || !fs.existsSync(nesRom)) {
    console.log("live-smoke: [NES] SKIP — BIZHAWK_TEST_NES_ROM not set");
    return;
  }

  await withSession({ label: "NES", rom: nesRom, cores: { NES: "NesHawk" } }, async (srv, info) => {
    assert.equal(info.system_id, "NES", `expected system_id === 'NES', got ${info.system_id}`);
    assert.equal(info.debug_supported, true, "expected debug_supported === true on NesHawk");
    console.log(
      `live-smoke: [NES] get_info OK (system_id=${info.system_id}, debug_supported=${info.debug_supported}, version=${info.bizhawk_version ?? "unknown"})`,
    );

    const gotLayers = await callToolJson(srv, "bizhawk_layers", { action: "get" });
    assert.equal(gotLayers.system, "NES");
    await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { background: false } });
    await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { background: true } });
    console.log("live-smoke: [NES] bizhawk_layers OK (background false->true)");
  });
}

async function main() {
  await runSnesPass();
  await runNesPass();
  console.log("live-smoke: ALL PASSED");
}

main().catch((err) => {
  console.error("live-smoke: FAILED:", err);
  process.exitCode = 1;
});
