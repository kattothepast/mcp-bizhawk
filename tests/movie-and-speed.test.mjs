import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SymbolTable } from "../dist/symbols.js";
import { handleToolCall } from "../dist/tools.js";

function makeMock(handler, { address = { host: "127.0.0.1", port: 8766 }, systemId = "SNES" } = {}) {
  const calls = [];
  let cachedSystemId = systemId;
  const client = {
    async call(method, params) {
      calls.push({ method, params });
      return handler(method, params);
    },
    getSystemId() {
      return cachedSystemId;
    },
    setSystemId(id) {
      cachedSystemId = id;
    },
    getAddress() {
      return address;
    },
  };
  return { client, calls };
}

test("bizhawk_speed get, set (percent, frameskip, unthrottled), and missing-all rejection", async () => {
  const { client, calls } = makeMock((method, params) => {
    if (method === "get_speed") {
      return { isturbo: false, approx_framerate: 60.1, percent: 200, frameskip: 1, unthrottled: true };
    }
    if (method === "set_speed") {
      return {
        percent: params.percent ?? null,
        frameskip: params.frameskip ?? null,
        unthrottled: params.unthrottled ?? null,
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const got = JSON.parse((await handleToolCall("bizhawk_speed", { action: "get" }, client)).content[0].text);
  assert.deepEqual(got, { isturbo: false, approx_framerate: 60.1, percent: 200, frameskip: 1, unthrottled: true });

  const setPct = JSON.parse((await handleToolCall("bizhawk_speed", { action: "set", percent: 400 }, client)).content[0].text);
  assert.deepEqual(setPct, { percent: 400, frameskip: null, unthrottled: null });

  const setFs = JSON.parse((await handleToolCall("bizhawk_speed", { action: "set", frameskip: 3 }, client)).content[0].text);
  assert.deepEqual(setFs, { percent: null, frameskip: 3, unthrottled: null });

  const setUnth = JSON.parse(
    (await handleToolCall("bizhawk_speed", { action: "set", unthrottled: true }, client)).content[0].text,
  );
  assert.deepEqual(setUnth, { percent: null, frameskip: null, unthrottled: true });
  assert.deepEqual(calls[3], { method: "set_speed", params: { unthrottled: true } });

  const setAll = JSON.parse(
    (await handleToolCall("bizhawk_speed", { action: "set", percent: 200, frameskip: 1, unthrottled: false }, client)).content[0].text,
  );
  assert.deepEqual(setAll, { percent: 200, frameskip: 1, unthrottled: false });
  assert.deepEqual(calls[4], { method: "set_speed", params: { percent: 200, frameskip: 1, unthrottled: false } });

  await assert.rejects(
    () => handleToolCall("bizhawk_speed", { action: "set" }, client),
    /at least one of 'percent', 'frameskip', or 'unthrottled'/,
  );
  assert.equal(calls.length, 5);
});

test("stepping tools forward fast: true and omit fast when unset", async () => {
  const { client, calls } = makeMock((method) => {
    if (method === "frame_advance") return 11;
    if (method === "play_input_sequence") return { played: 2, final_framecount: 13, observations: [] };
    if (method === "wait_for") return { matched: true, frames_elapsed: 1, value: 1 };
    throw new Error(`unexpected ${method}`);
  });

  await handleToolCall("bizhawk_frame_advance", { count: 10, fast: true }, client);
  await handleToolCall("bizhawk_frame_advance", { count: 1 }, client);
  await handleToolCall("bizhawk_play_input_sequence", { frames: [{ buttons: { A: true } }], fast: true }, client);
  await handleToolCall("bizhawk_wait_for", { address: 0x1a, op: "changed", max_frames: 60, fast: true }, client);
  await handleToolCall("bizhawk_wait_for", { address: 0x1a, op: "changed", max_frames: 60 }, client);

  assert.deepEqual(calls[0], { method: "frame_advance", params: { count: 10, fast: true } });
  assert.deepEqual(calls[1], { method: "frame_advance", params: { count: 1 } });
  assert.deepEqual(calls[2].params.fast, true);
  assert.equal(calls[3].params.fast, true);
  assert.equal("fast" in calls[4].params, false);
});

test("bizhawk_movie status, play, stop, save, set_readonly, get_input", async () => {
  const { client, calls } = makeMock((method, params) => {
    if (method === "movie_status") return { loaded: false };
    if (method === "movie_play") return { loaded: true, filename: params.path, mode: "PLAY", length: 120, read_only: true };
    if (method === "movie_stop") return { stopped: true, save_changes: params.save_changes ?? false };
    if (method === "movie_save") return { saved: true, filename: params.filename ?? "default.bk2" };
    if (method === "movie_set_readonly") return { read_only: params.read_only };
    if (method === "movie_get_input") return { frame: params.frame, input: { A: true }, mnemonic: "|..|..A.........|" };
    throw new Error(`unexpected ${method}`);
  });

  const status = JSON.parse((await handleToolCall("bizhawk_movie", { action: "status" }, client)).content[0].text);
  assert.deepEqual(status, { loaded: false });

  // play rejects missing file locally before RPC
  const missing = path.join(os.tmpdir(), `does-not-exist-${Date.now()}.bk2`);
  await assert.rejects(
    () => handleToolCall("bizhawk_movie", { action: "play", path: missing }, client),
    /Movie file not found/,
  );
  assert.equal(calls.length, 1);

  const tmpMovie = path.join(os.tmpdir(), `bizhawk-test-${Date.now()}.bk2`);
  fs.writeFileSync(tmpMovie, "PK");
  try {
    const played = JSON.parse((await handleToolCall("bizhawk_movie", { action: "play", path: tmpMovie }, client)).content[0].text);
    assert.equal(played.loaded, true);
    assert.equal(played.filename, tmpMovie);
    assert.deepEqual(calls[1], { method: "movie_play", params: { path: tmpMovie } });
  } finally {
    fs.rmSync(tmpMovie, { force: true });
  }

  const stopped = JSON.parse(
    (await handleToolCall("bizhawk_movie", { action: "stop", save_changes: true }, client)).content[0].text,
  );
  assert.deepEqual(stopped, { stopped: true, save_changes: true });

  const saved = JSON.parse(
    (await handleToolCall("bizhawk_movie", { action: "save", filename: "run.bk2" }, client)).content[0].text,
  );
  assert.deepEqual(saved, { saved: true, filename: "run.bk2" });

  await assert.rejects(
    () => handleToolCall("bizhawk_movie", { action: "set_readonly", read_only: "yes" }, client),
    /boolean 'read_only'/,
  );
  const ro = JSON.parse(
    (await handleToolCall("bizhawk_movie", { action: "set_readonly", read_only: false }, client)).content[0].text,
  );
  assert.deepEqual(ro, { read_only: false });

  await assert.rejects(
    () => handleToolCall("bizhawk_movie", { action: "get_input" }, client),
    /non-negative integer 'frame'/,
  );
  await assert.rejects(
    () => handleToolCall("bizhawk_movie", { action: "get_input", frame: -1 }, client),
    /non-negative integer 'frame'/,
  );
  const inp = JSON.parse(
    (await handleToolCall("bizhawk_movie", { action: "get_input", frame: 42, controller: 1 }, client)).content[0].text,
  );
  assert.equal(inp.frame, 42);
  assert.deepEqual(inp.input, { A: true });
  assert.deepEqual(calls[5], { method: "movie_get_input", params: { frame: 42, controller: 1 } });
});

test("bizhawk_launch status, start, restart, stop with mock launcher and missing launcher error", async () => {
  const { client } = makeMock(() => {
    throw new Error("no RPC expected");
  }, { address: { host: "127.0.0.1", port: 9123 } });

  await assert.rejects(
    () => handleToolCall("bizhawk_launch", { action: "status" }, client),
    /no launcher configured/,
  );

  const recorded = [];
  let running = false;
  const launcher = {
    status() {
      recorded.push({ op: "status" });
      return { running, pid: running ? 4321 : null, rom: running ? "game.sfc" : null, exe: "EmuHawk.exe", cores: null };
    },
    start(opts) {
      recorded.push({ op: "start", opts });
      running = true;
      return { running: true, pid: 4321, rom: opts.rom, exe: opts.exe ?? "EmuHawk.exe", cores: opts.cores ?? null };
    },
    async restart(opts) {
      recorded.push({ op: "restart", opts });
      running = true;
      return { running: true, pid: 5432, rom: opts.rom, exe: opts.exe ?? "EmuHawk.exe", cores: opts.cores ?? null };
    },
    async stop() {
      recorded.push({ op: "stop" });
      const was = running;
      running = false;
      return { stopped: was, pid: was ? 5432 : null };
    },
  };

  const st0 = JSON.parse((await handleToolCall("bizhawk_launch", { action: "status" }, client, { launcher })).content[0].text);
  assert.equal(st0.running, false);

  const started = JSON.parse(
    (
      await handleToolCall(
        "bizhawk_launch",
        { action: "start", rom: "C:\\roms\\game.sfc", cores: { SNES: "BSNES" }, movie: "run.bk2", exe: "C:\\emu\\EmuHawk.exe" },
        client,
        { launcher, luaPath: "C:\\lua\\bridge.lua" },
      )
    ).content[0].text,
  );
  assert.equal(started.running, true);
  assert.equal(started.pid, 4321);
  assert.deepEqual(recorded[1], {
    op: "start",
    opts: {
      rom: "C:\\roms\\game.sfc",
      host: "127.0.0.1",
      port: 9123,
      luaPath: "C:\\lua\\bridge.lua",
      cores: { SNES: "BSNES" },
      movie: "run.bk2",
      exe: "C:\\emu\\EmuHawk.exe",
    },
  });

  const restarted = JSON.parse(
    (
      await handleToolCall(
        "bizhawk_launch",
        { action: "restart", rom: "C:\\roms\\other.sfc" },
        client,
        { launcher, luaPath: "C:\\lua\\bridge.lua" },
      )
    ).content[0].text,
  );
  assert.equal(restarted.pid, 5432);
  assert.equal(recorded[2].op, "restart");

  const stopped = JSON.parse((await handleToolCall("bizhawk_launch", { action: "stop" }, client, { launcher })).content[0].text);
  assert.deepEqual(stopped, { stopped: true, pid: 5432 });

  // Throws when getAddress() returns null
  const { client: unlistened } = makeMock(() => {
    throw new Error("no RPC expected");
  }, { address: null });
  await assert.rejects(
    () => handleToolCall("bizhawk_launch", { action: "start", rom: "game.sfc" }, unlistened, { launcher }),
    /not listening yet/,
  );
});

test("bizhawk_observe applies formatFieldValue for signed, hex, enum, and bitfield", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bizhawk-layout-fmt-"));
  try {
    fs.writeFileSync(
      path.join(dir, "fmt.json"),
      JSON.stringify({
        name: "fmt_game",
        description: "Format test layout",
        system: "SNES",
        groups: {
          player: {
            description: "Player state",
            fields: [
              { name: "raw", domain: "WRAM", address: 0x10, width: "u8" },
              { name: "vel", domain: "WRAM", address: 0x11, width: "u8", signed: true },
              { name: "room", domain: "WRAM", address: 0x12, width: "u16le", hex: true },
              { name: "mode", domain: "WRAM", address: 0x14, width: "u8", enum: { "0": "title", "7": "dungeon" } },
              { name: "flags", domain: "WRAM", address: 0x15, width: "u8", bitfield: { "0": "boots", "2": "hookshot" } },
            ],
          },
        },
      }),
    );

    const { client } = makeMock((method) => {
      assert.equal(method, "read_fields");
      return { values: [42, 0xfe, 0x00ab, 7, 0b00000101] };
    });

    const res = JSON.parse(
      (await handleToolCall("bizhawk_observe", { layout: "fmt_game", group: "player" }, client, { layoutsDir: dir })).content[0].text,
    );
    assert.deepEqual(res.fields, {
      raw: 42,
      vel: -2,
      room: "0x00AB",
      mode: { raw: 7, label: "dungeon" },
      flags: { raw: 5, flags: ["boots", "hookshot"] },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bizhawk_get_info renders bizhawk_version when present", async () => {
  const { client } = makeMock(() => ({
    system_id: "SNES",
    rom_name: "alttp",
    framecount: 100,
    paused: true,
    bizhawk_version: "2.11",
  }));
  const text = (await handleToolCall("bizhawk_get_info", {}, client)).content[0].text;
  assert.match(text, /Version:    2\.11/);

  const { client: noVer } = makeMock(() => ({
    system_id: "SNES",
    rom_name: "alttp",
    framecount: 100,
  }));
  const textNoVer = (await handleToolCall("bizhawk_get_info", {}, noVer)).content[0].text;
  assert.doesNotMatch(textNoVer, /Version:/);
});

test("bizhawk_symbols(action='load', format=...) forwards format", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bizhawk-sym-fmt-"));
  try {
    // Use a .sym file with a non-[labels] section: auto-detect chooses 'wla' (0 entries),
    // while explicit format='nocash' ignores section headers and loads the label.
    const symPath = path.join(dir, "labels.sym");
    fs.writeFileSync(symPath, "[other]\n00:8000 ResetHandler\n");

    const symbols = new SymbolTable();
    const { client } = makeMock(() => {
      throw new Error("no RPC expected");
    });

    const autoRes = JSON.parse(
      (await handleToolCall("bizhawk_symbols", { action: "load", path: symPath }, client, { symbols })).content[0].text,
    );
    assert.equal(autoRes.format, "wla");
    assert.equal(autoRes.count, 0);

    const loadRes = JSON.parse(
      (await handleToolCall("bizhawk_symbols", { action: "load", path: symPath, format: "nocash" }, client, { symbols })).content[0].text,
    );
    assert.equal(loadRes.format, "nocash");
    assert.equal(loadRes.count, 1);
    assert.equal(symbols.resolve("ResetHandler"), 0x8000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
