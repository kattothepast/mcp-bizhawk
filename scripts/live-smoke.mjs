import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BizhawkServer } from "../dist/bizhawk.js";
import { BizhawkLauncher, DEFAULT_EMUHAWK_EXE } from "../dist/launcher.js";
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
const moviePath = process.env.BIZHAWK_TEST_MOVIE;
const snesCore = process.env.BIZHAWK_SNES_CORE || DEFAULT_SNES_CORE;

if (!rom1 || !fs.existsSync(rom1)) {
  console.log(
    "live-smoke: SKIP — set BIZHAWK_TEST_ROM to an existing ROM path to run " +
      "(optional: BIZHAWK_EXE, BIZHAWK_TEST_ROM_2, BIZHAWK_SNES_CORE, BIZHAWK_TEST_NES_ROM, BIZHAWK_TEST_MOVIE).",
  );
  process.exit(0);
}

if (!fs.existsSync(emuhawkExe)) {
  console.log(`live-smoke: SKIP — EmuHawk.exe not found at ${emuhawkExe}.`);
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callToolJson(srv, name, args = {}, opts = {}) {
  const res = await handleToolCall(name, args, srv, opts);
  const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
  if (res.isError) {
    throw new Error(`${name} returned error: ${text}`);
  }
  return JSON.parse(text);
}

async function withSession({ label, rom, cores }, fn) {
  const launcher = new BizhawkLauncher();
  const srv = new BizhawkServer({ port: 0, host: "127.0.0.1", timeoutMs: 20_000 });
  const opts = { launcher, luaPath: bridgeLua };

  try {
    await srv.start();
    const coreDesc = Object.entries(cores)
      .map(([sys, core]) => `${sys}=${core}`)
      .join(", ");
    console.log(`live-smoke: [${label}] launching via bizhawk_launch (${coreDesc}, wait_ready=true)...`);
    const started = await callToolJson(
      srv,
      "bizhawk_launch",
      {
        action: "start",
        rom,
        exe: emuhawkExe,
        cores,
        wait_ready: true,
        timeout_ms: READY_DEADLINE_MS,
      },
      opts,
    );
    assert.equal(started.running, true, "expected launcher.running === true");
    assert.equal(started.ready, true, "expected launcher.ready === true");
    assert.ok(typeof started.pid === "number", "expected numeric pid");

    const info = await srv.call("get_info");
    await fn(srv, info, opts);
  } finally {
    try {
      await callToolJson(srv, "bizhawk_launch", { action: "stop" }, opts);
    } catch {
      await launcher.stop();
    }
    try {
      await srv.stop();
    } catch {}
    await sleep(500);
  }
}

async function runSnesPass() {
  const total = 12;
  await withSession({ label: "SNES", rom: rom1, cores: { SNES: snesCore } }, async (srv, info) => {
    // 1. bizhawk_get_info / get_info
    assert.ok(typeof info.system_id === "string" && info.system_id.length > 0, "expected system_id");
    assert.equal(info.paused, true, "expected emulator to start paused");
    const infoText = (await handleToolCall("bizhawk_get_info", {}, srv)).content[0].text;
    assert.ok(infoText.includes(info.system_id), "bizhawk_get_info should include system_id");
    if (info.bizhawk_version !== undefined && info.bizhawk_version !== null) {
      assert.ok(infoText.includes(info.bizhawk_version), "bizhawk_get_info should include bizhawk_version");
    }
    console.log(
      `live-smoke: [1/${total}] bizhawk_launch + get_info OK (${info.system_id}, frame=${info.framecount}, paused=${info.paused}, version=${info.bizhawk_version ?? "unknown"})`,
    );

    // 2. bizhawk_observe (formatted vs raw: true)
    const obsFmt = await callToolJson(srv, "bizhawk_observe", { layout: "alttpr", group: "core" });
    const obsRaw = await callToolJson(srv, "bizhawk_observe", { layout: "alttpr", group: "core", raw: true });
    assert.equal(typeof obsFmt.fields.module, "object", "expected formatted module object");
    assert.equal(typeof obsRaw.fields.module, "number", "expected raw numeric module");
    console.log(`live-smoke: [2/${total}] bizhawk_observe OK (fmt=${JSON.stringify(obsFmt.fields.module)}, raw=${obsRaw.fields.module})`);

    // 3. bizhawk_mem_state
    const saved = await callToolJson(srv, "bizhawk_mem_state", { action: "save", name: "smoke" });
    const savedFrame = typeof saved.frame === "number" ? saved.frame : (await srv.call("get_info")).framecount;
    await srv.call("frame_advance", { count: 5 });
    const loaded = await callToolJson(srv, "bizhawk_mem_state", { action: "load", name: "smoke" });
    const loadedFrame = typeof loaded.frame === "number" ? loaded.frame : (await srv.call("get_info")).framecount;
    assert.equal(loadedFrame, savedFrame, `expected frame restored to ${savedFrame}, got ${loadedFrame}`);
    await callToolJson(srv, "bizhawk_mem_state", { action: "delete", name: "smoke" });
    console.log(`live-smoke: [3/${total}] bizhawk_mem_state OK (restored frame ${loadedFrame})`);

    // 4. bizhawk_layers (SNES only)
    const gotLayers = await callToolJson(srv, "bizhawk_layers", { action: "get" });
    assert.equal(gotLayers.system, "SNES");
    const setOff = await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { bg1: false } });
    if (snesCore === "BSNES") {
      assert.equal(setOff.layers.bg1, false, "expected bg1 to be false on BSNES");
    } else if (setOff.warning) {
      console.log(`live-smoke: bizhawk_layers warning (${snesCore}): ${setOff.warning}`);
    }
    await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { bg1: true } });
    console.log(`live-smoke: [4/${total}] bizhawk_layers OK`);

    const domains = Array.isArray(info.memory_domains) ? info.memory_domains : [];

    // 5. bizhawk_scan_pattern
    const scanDomain = domains.includes("CARTROM") ? "CARTROM" : "WRAM";
    const sample = await srv.call("read_range", { address: 0, length: 4, domain: scanDomain });
    assert.ok(Array.isArray(sample) && sample.length === 4, "expected 4 bytes from read_range");
    const hex = (b) => b.toString(16).toUpperCase().padStart(2, "0");
    const pattern = `${hex(sample[0])} ?? ${hex(sample[2])} ${hex(sample[3])}`;
    const scanRes = await callToolJson(srv, "bizhawk_scan_pattern", { pattern, domain: scanDomain, start: 0, length: 64 });
    assert.ok(Array.isArray(scanRes.addresses) && scanRes.addresses.includes(0), `expected "${pattern}" at 0`);
    console.log(`live-smoke: [5/${total}] bizhawk_scan_pattern OK (${pattern} in ${scanDomain})`);

    // 6. bizhawk_wait_for immediate match
    const waitDomain = domains.includes("WRAM") ? "WRAM" : undefined;
    const v = await srv.call("read8", { address: 0, ...(waitDomain ? { domain: waitDomain } : {}) });
    const waitRes = await callToolJson(srv, "bizhawk_wait_for", {
      ...(waitDomain ? { domain: waitDomain } : {}),
      address: 0,
      op: "eq",
      value: v,
      max_frames: 5,
    });
    assert.equal(waitRes.matched, true);
    assert.equal(waitRes.frames_elapsed, 0);
    console.log(`live-smoke: [6/${total}] bizhawk_wait_for immediate OK (value=${v}, frames_elapsed=0)`);

    // 7. bizhawk_wait_for multi-frame timeout + hold_buttons
    const timeoutRes = await callToolJson(srv, "bizhawk_wait_for", {
      ...(waitDomain ? { domain: waitDomain } : {}),
      address: 0,
      width: "u8",
      op: "eq",
      value: 0x100,
      max_frames: 3,
      hold_buttons: ["Start"],
    });
    assert.equal(timeoutRes.matched, false);
    assert.equal(timeoutRes.reason, "timeout");
    assert.equal(timeoutRes.frames_elapsed, 3);
    console.log(`live-smoke: [7/${total}] bizhawk_wait_for timeout+hold_buttons OK (frames_elapsed=3)`);

    // 8. bizhawk_wait_for changed (advance past boot into NMI if needed; WRAM $1A frame counter)
    await srv.call("frame_advance", { count: 160 });
    const changedRes = await callToolJson(srv, "bizhawk_wait_for", {
      layout: "alttpr",
      group: "core",
      field: "frame_counter",
      op: "changed",
      max_frames: 60,
    });
    assert.equal(changedRes.matched, true, `expected frame_counter to change, got ${JSON.stringify(changedRes)}`);
    assert.ok(changedRes.frames_elapsed >= 1);
    console.log(`live-smoke: [8/${total}] bizhawk_wait_for changed OK (frames_elapsed=${changedRes.frames_elapsed})`);

    // 9. bizhawk_wait_for breakpoint early exit (write bp on WRAM $1A via System Bus 0x7E001A)
    const bpAdd = await callToolJson(srv, "bizhawk_set_breakpoint", {
      action: "add",
      type: "write",
      address: 0x00001a,
      scope: "System Bus",
      pause_on_hit: true,
    });
    const bpWait = await callToolJson(srv, "bizhawk_wait_for", {
      address: 0,
      domain: "WRAM",
      width: "u8",
      op: "eq",
      value: 0x100,
      max_frames: 30,
    });
    await callToolJson(srv, "bizhawk_set_breakpoint", { action: "remove", id: bpAdd.id });
    assert.equal(bpWait.matched, false);
    assert.equal(bpWait.reason, "breakpoint", `expected breakpoint early exit, got ${JSON.stringify(bpWait)}`);
    assert.ok(bpWait.frames_elapsed < 30);
    console.log(`live-smoke: [9/${total}] bizhawk_wait_for breakpoint OK (frames_elapsed=${bpWait.frames_elapsed})`);

    // 10. bizhawk_speed
    const speed = await callToolJson(srv, "bizhawk_speed", { action: "get" });
    assert.ok(typeof speed.isturbo === "boolean" || speed.isturbo === null);
    await callToolJson(srv, "bizhawk_speed", { action: "set", percent: 200 });
    await callToolJson(srv, "bizhawk_speed", { action: "set", percent: 100 });
    console.log(`live-smoke: [10/${total}] bizhawk_speed OK (isturbo=${speed.isturbo}, set 200->100)`);

    // 11. bizhawk_movie (status + optional real .bk2)
    const movie = await callToolJson(srv, "bizhawk_movie", { action: "status" });
    assert.equal(movie.loaded, false);
    if (moviePath && fs.existsSync(moviePath)) {
      const played = await callToolJson(srv, "bizhawk_movie", { action: "play", path: moviePath });
      assert.equal(played.loaded, true);
      await callToolJson(srv, "bizhawk_movie", { action: "get_input", frame: 0 });
      await callToolJson(srv, "bizhawk_movie", { action: "set_readonly", read_only: true });
      await callToolJson(srv, "bizhawk_movie", { action: "stop", save_changes: false });
      console.log(`live-smoke: [11/${total}] bizhawk_movie OK (played ${moviePath})`);
    } else {
      console.log(`live-smoke: [11/${total}] bizhawk_movie OK (loaded=false; set BIZHAWK_TEST_MOVIE for .bk2 test)`);
    }

    // 12. bizhawk_close_rom + bizhawk_load_rom (from no-ROM state)
    const closed = await callToolJson(srv, "bizhawk_close_rom", {});
    assert.equal(closed.closed, true);
    const nextRom = rom2 && fs.existsSync(rom2) ? rom2 : rom1;
    const loaded2 = await callToolJson(srv, "bizhawk_load_rom", { path: nextRom });
    assert.equal(loaded2.paused, true);
    const listed = await callToolJson(srv, "bizhawk_mem_state", { action: "list" });
    assert.deepEqual(listed.states, []);
    console.log(`live-smoke: [12/${total}] bizhawk_close_rom + bizhawk_load_rom OK (${nextRom})`);
  });
}

async function runNesPass() {
  if (!nesRom || !fs.existsSync(nesRom)) {
    console.log("live-smoke: [NES] SKIP — BIZHAWK_TEST_NES_ROM not set");
    return;
  }

  await withSession({ label: "NES", rom: nesRom, cores: { NES: "NesHawk" } }, async (srv, info) => {
    assert.equal(info.system_id, "NES");
    assert.equal(info.debug_supported, true);
    const gotLayers = await callToolJson(srv, "bizhawk_layers", { action: "get" });
    assert.equal(gotLayers.system, "NES");
    await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { background: false } });
    await callToolJson(srv, "bizhawk_layers", { action: "set", layers: { background: true } });
    console.log("live-smoke: [NES] get_info + bizhawk_layers OK");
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
