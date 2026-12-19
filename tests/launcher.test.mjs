import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BizhawkLauncher,
  DEFAULT_EMUHAWK_EXE,
  applyConfigOverrides,
  buildConfigGenScript,
} from "../dist/launcher.js";

function createMockChild(pid = 1234, { autoExit = true } = {}) {
  const exitListeners = new Set();
  const child = {
    pid,
    exitCode: null,
    killed: false,
    killCalls: 0,
    killSignals: [],
    kill(signal) {
      child.killCalls += 1;
      child.killSignals.push(signal);
      child.killed = true;
      if (autoExit === true && child.exitCode === null) {
        child.emitExit(0);
      }
      return true;
    },
    once(event, listener) {
      if (event === "exit") {
        exitListeners.add(listener);
      }
      return child;
    },
    emitExit(code = 0) {
      child.exitCode = code;
      const listeners = [...exitListeners];
      exitListeners.clear();
      for (const fn of listeners) {
        fn();
      }
    },
  };
  return child;
}

const VALID_EXE = "C:\\mock\\EmuHawk.exe";
const VALID_ROM = "C:\\mock\\game.sfc";
const VALID_LUA = "C:\\mock\\bridge.lua";
const VALID_MOVIE = "C:\\mock\\run.bk2";

function makeBaseOpts(overrides = {}) {
  return {
    exe: VALID_EXE,
    rom: VALID_ROM,
    luaPath: VALID_LUA,
    host: "127.0.0.1",
    port: 12345,
    ...overrides,
  };
}

function createHarness({
  existingPaths = [VALID_EXE, VALID_ROM, VALID_LUA, VALID_MOVIE],
  pids = [1001, 2002],
  hideWindow,
  autoExit = true,
  stopTimeoutMs = 50,
  generateConfig,
  spawn,
} = {}) {
  const existing = new Set(existingPaths);
  const spawnCalls = [];
  const generateCalls = [];
  const removedFiles = [];
  const rmCalls = [];
  const children = [];
  const hideCalls = [];
  let pidIdx = 0;

  const launcher = new BizhawkLauncher({
    existsSync: (p) => existing.has(p),
    generateConfig: (opts) => {
      generateCalls.push(opts);
      generateConfig?.(opts);
    },
    rmSync: (p, opts) => {
      const target = String(p);
      removedFiles.push(target);
      rmCalls.push({ path: target, opts });
    },
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      if (spawn) return spawn(cmd, args, opts);
      const child = createMockChild(pids[pidIdx++] ?? 9999, { autoExit });
      children.push(child);
      return child;
    },
    stopTimeoutMs,
    hideWindow:
      hideWindow ??
      ((pid) => {
        const entry = { pid, stopCalls: 0 };
        hideCalls.push(entry);
        return {
          stop() {
            entry.stopCalls += 1;
          },
        };
      }),
  });

  return { launcher, spawnCalls, generateCalls, removedFiles, rmCalls, children, hideCalls };
}

describe("BizhawkLauncher", () => {
  it("exports DEFAULT_EMUHAWK_EXE", () => {
    assert.equal(DEFAULT_EMUHAWK_EXE, "C:\\Users\\cody\\Projects\\bizhawk-mcp\\EmuHawk.exe");
  });

  it("throws clear errors when exe, rom, luaPath, or movie is missing", () => {
    const missingExe = createHarness({ existingPaths: [VALID_ROM, VALID_LUA] });
    assert.throws(() => missingExe.launcher.start(makeBaseOpts()), /EmuHawk executable not found/i);

    const missingRom = createHarness({ existingPaths: [VALID_EXE, VALID_LUA] });
    assert.throws(() => missingRom.launcher.start(makeBaseOpts()), /ROM file not found/i);

    const missingLua = createHarness({ existingPaths: [VALID_EXE, VALID_ROM] });
    assert.throws(() => missingLua.launcher.start(makeBaseOpts()), /Lua bridge script not found/i);

    const missingMovie = createHarness({ existingPaths: [VALID_EXE, VALID_ROM, VALID_LUA] });
    assert.throws(
      () => missingMovie.launcher.start(makeBaseOpts({ movie: VALID_MOVIE })),
      /Movie file not found/i,
    );
  });

  it("validates host and port", () => {
    const h = createHarness();
    assert.throws(() => h.launcher.start(makeBaseOpts({ host: "" })), /host/i);
    assert.throws(() => h.launcher.start(makeBaseOpts({ host: "   " })), /host/i);
    assert.throws(() => h.launcher.start(makeBaseOpts({ port: 0 })), /port/i);
    assert.throws(() => h.launcher.start(makeBaseOpts({ port: -5 })), /port/i);
  });

  it("generates isolated temp config and builds expected args without cores or movie", () => {
    const { launcher, spawnCalls, generateCalls } = createHarness();
    const status = launcher.start(makeBaseOpts());

    assert.equal(generateCalls.length, 1);
    const gen = generateCalls[0];
    assert.equal(gen.exe, VALID_EXE);
    assert.equal(gen.cores, undefined);
    assert.equal(gen.mute, undefined);
    assert.equal(gen.unthrottled, undefined);
    assert.equal(path.dirname(gen.baseCfgPath), os.tmpdir());
    assert.equal(path.dirname(gen.finalCfgPath), os.tmpdir());
    assert.equal(path.dirname(gen.saveRamRoot), os.tmpdir());
    assert.match(path.basename(gen.baseCfgPath), /^bizhawk-mcp-base-.+\.ini$/);
    assert.match(path.basename(gen.finalCfgPath), /^bizhawk-mcp-cfg-.+\.ini$/);
    assert.match(path.basename(gen.saveRamRoot), /^bizhawk-mcp-saveram-.+$/);

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, VALID_EXE);
    assert.deepEqual(spawnCalls[0].args, [
      `--config=${gen.finalCfgPath}`,
      "--socket_ip=127.0.0.1",
      "--socket_port=12345",
      `--lua=${VALID_LUA}`,
      VALID_ROM,
    ]);
    assert.deepEqual(status, {
      running: true,
      pid: 1001,
      rom: VALID_ROM,
      exe: VALID_EXE,
      cores: null,
      hidden: true,
    });
  });

  it("generates temp config and builds expected args with cores and movie", () => {
    const { launcher, spawnCalls, generateCalls } = createHarness();
    const status = launcher.start(
      makeBaseOpts({
        cores: { SNES: "BSNES", NES: "NesHawk" },
        movie: VALID_MOVIE,
      }),
    );

    assert.equal(generateCalls.length, 1);
    const gen = generateCalls[0];
    assert.equal(gen.exe, VALID_EXE);
    assert.deepEqual(gen.cores, { SNES: "BSNES", NES: "NesHawk" });
    assert.equal(path.dirname(gen.baseCfgPath), os.tmpdir());
    assert.equal(path.dirname(gen.finalCfgPath), os.tmpdir());
    assert.equal(path.dirname(gen.saveRamRoot), os.tmpdir());
    assert.match(path.basename(gen.baseCfgPath), /^bizhawk-mcp-base-.+\.ini$/);
    assert.match(path.basename(gen.finalCfgPath), /^bizhawk-mcp-cfg-.+\.ini$/);
    assert.match(path.basename(gen.saveRamRoot), /^bizhawk-mcp-saveram-.+$/);

    assert.equal(spawnCalls.length, 1);
    assert.deepEqual(spawnCalls[0].args, [
      `--config=${gen.finalCfgPath}`,
      "--socket_ip=127.0.0.1",
      "--socket_port=12345",
      `--lua=${VALID_LUA}`,
      `--movie=${VALID_MOVIE}`,
      VALID_ROM,
    ]);
    assert.deepEqual(status, {
      running: true,
      pid: 1001,
      rom: VALID_ROM,
      exe: VALID_EXE,
      cores: { SNES: "BSNES", NES: "NesHawk" },
      hidden: true,
    });
  });

  it("rejects double-start while running", () => {
    const { launcher, spawnCalls } = createHarness();
    launcher.start(makeBaseOpts());
    assert.throws(
      () => launcher.start(makeBaseOpts()),
      /already running \(pid 1001\)\. Call stop or restart first\./,
    );
    assert.equal(spawnCalls.length, 1);
  });

  it("reflects running vs exited status and cleans temp files on exit", () => {
    const { launcher, children, generateCalls, removedFiles, rmCalls } = createHarness();
    assert.deepEqual(launcher.status(), {
      running: false,
      pid: null,
      rom: null,
      exe: null,
      cores: null,
      hidden: false,
    });

    launcher.start(makeBaseOpts({ cores: { SNES: "BSNES" } }));
    assert.equal(launcher.status().running, true);
    assert.equal(launcher.status().pid, 1001);

    children[0].emitExit(0);
    assert.deepEqual(launcher.status(), {
      running: false,
      pid: null,
      rom: null,
      exe: null,
      cores: null,
      hidden: false,
    });
    const gen = generateCalls[0];
    assert.deepEqual(removedFiles, [gen.baseCfgPath, gen.finalCfgPath, gen.saveRamRoot]);
    assert.ok(rmCalls.every((c) => c.opts?.recursive === true && c.opts?.force === true));
  });

  it("cleans temp files including saveRamRoot when start fails", () => {
    const hGen = createHarness({
      generateConfig: () => {
        throw new Error("config failed");
      },
    });
    assert.throws(() => hGen.launcher.start(makeBaseOpts()), /config failed/);
    assert.deepEqual(hGen.removedFiles, [
      hGen.generateCalls[0].baseCfgPath,
      hGen.generateCalls[0].finalCfgPath,
      hGen.generateCalls[0].saveRamRoot,
    ]);
    assert.ok(hGen.rmCalls.every((c) => c.opts?.recursive === true && c.opts?.force === true));

    const hSpawn = createHarness({
      spawn: () => {
        throw new Error("spawn failed");
      },
    });
    assert.throws(() => hSpawn.launcher.start(makeBaseOpts()), /spawn failed/);
    assert.deepEqual(hSpawn.removedFiles, [
      hSpawn.generateCalls[0].baseCfgPath,
      hSpawn.generateCalls[0].finalCfgPath,
      hSpawn.generateCalls[0].saveRamRoot,
    ]);
    assert.ok(hSpawn.rmCalls.every((c) => c.opts?.recursive === true && c.opts?.force === true));
  });

  it("stop kills running process, cleans temp files, and is idempotent", async () => {
    const { launcher, children, generateCalls, removedFiles, rmCalls } = createHarness();
    launcher.start(makeBaseOpts({ cores: { SNES: "BSNES" } }));

    const first = await launcher.stop();
    assert.deepEqual(first, { stopped: true, pid: 1001 });
    assert.equal(children[0].killCalls, 1);
    const gen = generateCalls[0];
    assert.deepEqual(removedFiles, [gen.baseCfgPath, gen.finalCfgPath, gen.saveRamRoot]);
    assert.ok(rmCalls.every((c) => c.opts?.recursive === true && c.opts?.force === true));
    assert.equal(launcher.status().running, false);

    const second = await launcher.stop();
    assert.deepEqual(second, { stopped: false, pid: null });
    assert.equal(children[0].killCalls, 1);
  });

  it("stop waits for exit before resolving and removing temp files", async () => {
    const { launcher, children, removedFiles, generateCalls } = createHarness({
      autoExit: false,
      stopTimeoutMs: 500,
    });
    launcher.start(makeBaseOpts());

    let resolved = false;
    const stopPromise = launcher.stop().then((res) => {
      resolved = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(resolved, false);
    assert.equal(children[0].killCalls, 1);
    assert.deepEqual(removedFiles, []);

    children[0].emitExit(0);
    const res = await stopPromise;
    assert.equal(resolved, true);
    assert.deepEqual(res, { stopped: true, pid: 1001 });
    const gen = generateCalls[0];
    assert.deepEqual(removedFiles, [gen.baseCfgPath, gen.finalCfgPath, gen.saveRamRoot]);
  });

  it("stop times out gracefully with fallback SIGKILL when exit never fires", async () => {
    const { launcher, children, removedFiles, generateCalls } = createHarness({
      autoExit: false,
      stopTimeoutMs: 25,
    });
    launcher.start(makeBaseOpts());

    const res = await launcher.stop();
    assert.deepEqual(res, { stopped: true, pid: 1001 });
    assert.equal(children[0].killCalls, 2);
    assert.deepEqual(children[0].killSignals, [undefined, "SIGKILL"]);
    const gen = generateCalls[0];
    assert.deepEqual(removedFiles, [gen.baseCfgPath, gen.finalCfgPath, gen.saveRamRoot]);
    assert.equal(launcher.status().running, false);
  });

  it("restart waits for previous process to exit before starting a new one", async () => {
    const { launcher, children, spawnCalls } = createHarness({
      pids: [1001, 2002],
      autoExit: false,
      stopTimeoutMs: 500,
    });
    launcher.start(makeBaseOpts());

    const restartPromise = launcher.restart(makeBaseOpts({ port: 54321 }));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(children[0].killCalls, 1);
    assert.equal(spawnCalls.length, 1);

    children[0].emitExit(0);
    const next = await restartPromise;
    assert.equal(spawnCalls.length, 2);
    assert.ok(spawnCalls[1].args.includes("--socket_port=54321"));
    assert.deepEqual(next, {
      running: true,
      pid: 2002,
      rom: VALID_ROM,
      exe: VALID_EXE,
      cores: null,
      hidden: true,
    });
  });

  it("late exit after timed-out restart does not reset the restarted child", async () => {
    const { launcher, children } = createHarness({
      pids: [1001, 2002],
      autoExit: false,
      stopTimeoutMs: 25,
    });
    launcher.start(makeBaseOpts());
    await launcher.restart(makeBaseOpts({ port: 54321 }));

    children[0].emitExit(0);
    assert.equal(launcher.status().running, true);
    assert.equal(launcher.status().pid, 2002);
  });

  it("applyConfigOverrides rewrites Save RAM entries to unique subdirs and leaves others unchanged", () => {
    const saveRamRoot = path.join(os.tmpdir(), `bizhawk-test-saveram-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      const cfg = {
        PreferredCores: { NES: "QuickNES" },
        PathEntries: {
          Paths: [
            { Type: "Save RAM", Path: "./SaveRAM", System: "SNES" },
            { Type: "Save RAM", Path: "./SaveRAM", System: "NES" },
            { Type: "Save RAM", Path: "./SaveRAM", System: "Bad:Name/With*Chars?" },
            { Type: "Save RAM", Path: "./SaveRAM", System: "" },
            { Type: "Save RAM", Path: "./SaveRAM" },
            { Type: "ROM", Path: ".", System: "SNES" },
            { Type: "Savestates", Path: "./State", System: "SNES" },
          ],
        },
      };

      applyConfigOverrides(cfg, {
        saveRamRoot,
        cores: { SNES: "BSNES" },
        mute: true,
        unthrottled: true,
      });

      assert.deepEqual(cfg.PreferredCores, { NES: "QuickNES", SNES: "BSNES" });
      assert.equal(cfg.SoundEnabled, false);
      assert.equal(cfg.SoundEnabledNormal, false);
      assert.equal(cfg.SoundEnabledRWFF, false);
      assert.equal(cfg.Unthrottled, true);

      assert.equal(fs.existsSync(saveRamRoot), true);
      const saveRamEntries = cfg.PathEntries.Paths.filter((e) => e.Type === "Save RAM");
      assert.equal(saveRamEntries.length, 5);
      const seen = new Set();
      for (const entry of saveRamEntries) {
        assert.equal(path.isAbsolute(entry.Path), true);
        assert.equal(path.dirname(entry.Path), saveRamRoot);
        assert.equal(fs.existsSync(entry.Path), true);
        assert.equal(seen.has(entry.Path.toLowerCase()), false);
        seen.add(entry.Path.toLowerCase());
      }
      assert.equal(saveRamEntries[0].Path, path.join(saveRamRoot, "SNES"));
      assert.equal(saveRamEntries[1].Path, path.join(saveRamRoot, "NES"));
      assert.equal(saveRamEntries[3].Path, path.join(saveRamRoot, "default"));
      assert.equal(saveRamEntries[4].Path, path.join(saveRamRoot, "default-2"));

      const romEntry = cfg.PathEntries.Paths.find((e) => e.Type === "ROM");
      const stateEntry = cfg.PathEntries.Paths.find((e) => e.Type === "Savestates");
      assert.equal(romEntry.Path, ".");
      assert.equal(stateEntry.Path, "./State");
    } finally {
      fs.rmSync(saveRamRoot, { recursive: true, force: true });
    }
  });

  it("generates temp config with mute: true when requested or BIZHAWK_MUTE=1", async () => {
    const { launcher, spawnCalls, generateCalls } = createHarness();
    launcher.start(makeBaseOpts({ mute: true }));
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0].mute, true);
    assert.equal(generateCalls[0].cores, undefined);
    assert.equal(spawnCalls[0].args[0], `--config=${generateCalls[0].finalCfgPath}`);
    await launcher.stop();

    const prev = process.env.BIZHAWK_MUTE;
    process.env.BIZHAWK_MUTE = "1";
    try {
      const h2 = createHarness();
      h2.launcher.start(makeBaseOpts());
      assert.equal(h2.generateCalls.length, 1);
      assert.equal(h2.generateCalls[0].mute, true);

      // Explicit mute: false overrides BIZHAWK_MUTE=1 (still generates config for Save RAM isolation).
      const h3 = createHarness();
      h3.launcher.start(makeBaseOpts({ mute: false }));
      assert.equal(h3.generateCalls.length, 1);
      assert.equal(h3.generateCalls[0].mute, undefined);
    } finally {
      if (prev === undefined) delete process.env.BIZHAWK_MUTE;
      else process.env.BIZHAWK_MUTE = prev;
    }
  });

  it("hides window by default and passes windowsHide: true", () => {
    const prev = process.env.BIZHAWK_VISIBLE;
    delete process.env.BIZHAWK_VISIBLE;
    try {
      const { launcher, spawnCalls, hideCalls } = createHarness({ pids: [4242] });
      const status = launcher.start(makeBaseOpts());
      assert.equal(status.hidden, true);
      assert.equal(status.warning, undefined);
      assert.deepEqual(spawnCalls[0].opts, { windowsHide: true });
      assert.equal(hideCalls.length, 1);
      assert.equal(hideCalls[0].pid, 4242);
      assert.equal(hideCalls[0].stopCalls, 0);
    } finally {
      if (prev !== undefined) process.env.BIZHAWK_VISIBLE = prev;
    }
  });

  it("skips hider and reports hidden: false for visible: true or BIZHAWK_VISIBLE=1", () => {
    const prev = process.env.BIZHAWK_VISIBLE;
    delete process.env.BIZHAWK_VISIBLE;
    try {
      const h1 = createHarness();
      const s1 = h1.launcher.start(makeBaseOpts({ visible: true }));
      assert.equal(s1.hidden, false);
      assert.deepEqual(h1.spawnCalls[0].opts, { windowsHide: false });
      assert.equal(h1.hideCalls.length, 0);

      process.env.BIZHAWK_VISIBLE = "1";
      const h2 = createHarness();
      const s2 = h2.launcher.start(makeBaseOpts());
      assert.equal(s2.hidden, false);
      assert.deepEqual(h2.spawnCalls[0].opts, { windowsHide: false });
      assert.equal(h2.hideCalls.length, 0);

      // Explicit visible: false overrides BIZHAWK_VISIBLE=1.
      const h3 = createHarness();
      const s3 = h3.launcher.start(makeBaseOpts({ visible: false }));
      assert.equal(s3.hidden, true);
      assert.equal(h3.hideCalls.length, 1);
    } finally {
      if (prev === undefined) delete process.env.BIZHAWK_VISIBLE;
      else process.env.BIZHAWK_VISIBLE = prev;
    }
  });

  it("stops the hider helper on stop() and on child exit", async () => {
    const h1 = createHarness();
    h1.launcher.start(makeBaseOpts());
    assert.equal(h1.hideCalls[0].stopCalls, 0);
    await h1.launcher.stop();
    assert.equal(h1.hideCalls[0].stopCalls, 1);

    const h2 = createHarness();
    h2.launcher.start(makeBaseOpts());
    h2.children[0].emitExit(0);
    assert.equal(h2.hideCalls[0].stopCalls, 1);
  });

  it("proceeds with a warning if the window hider fails to start", () => {
    const { launcher } = createHarness({
      hideWindow: () => {
        throw new Error("powershell unavailable");
      },
    });
    const status = launcher.start(makeBaseOpts());
    assert.equal(status.running, true);
    assert.equal(status.hidden, true);
    assert.match(status.warning ?? "", /powershell unavailable/);
  });

  it("buildConfigGenScript launches hidden and closes via WM_CLOSE without requiring CloseMainWindow", () => {
    const script = buildConfigGenScript(VALID_EXE, "C:\\tmp\\base.ini");
    assert.match(script, /-WindowStyle Hidden/);
    assert.doesNotMatch(script, /MainWindowHandle\s+-eq\s+0/);
    assert.doesNotMatch(script, /CloseMainWindow/);
    assert.match(script, /PostMessage/);
    assert.match(script, /0x0010/);
    assert.match(script, /ConvertFrom-Json/);
    assert.match(script, /ShowWindow/);
    assert.match(script, /\.Kill\(\)/);
  });

  it("generates temp config with unthrottled: true when requested or BIZHAWK_UNTHROTTLED=1", async () => {
    const { launcher, generateCalls } = createHarness();
    launcher.start(makeBaseOpts({ unthrottled: true }));
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0].unthrottled, true);
    await launcher.stop();

    const prev = process.env.BIZHAWK_UNTHROTTLED;
    process.env.BIZHAWK_UNTHROTTLED = "1";
    try {
      const h2 = createHarness();
      h2.launcher.start(makeBaseOpts());
      assert.equal(h2.generateCalls.length, 1);
      assert.equal(h2.generateCalls[0].unthrottled, true);

      // Explicit unthrottled: false overrides BIZHAWK_UNTHROTTLED=1 (still generates config for Save RAM isolation).
      const h3 = createHarness();
      h3.launcher.start(makeBaseOpts({ unthrottled: false }));
      assert.equal(h3.generateCalls.length, 1);
      assert.equal(h3.generateCalls[0].unthrottled, undefined);
    } finally {
      if (prev === undefined) delete process.env.BIZHAWK_UNTHROTTLED;
      else process.env.BIZHAWK_UNTHROTTLED = prev;
    }
  });
});
