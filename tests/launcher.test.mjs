import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { BizhawkLauncher, DEFAULT_EMUHAWK_EXE, buildConfigGenScript } from "../dist/launcher.js";

function createMockChild(pid = 1234) {
  let exitListener = null;
  const child = {
    pid,
    exitCode: null,
    killed: false,
    killCalls: 0,
    kill() {
      child.killCalls += 1;
      child.killed = true;
      return true;
    },
    once(event, listener) {
      if (event === "exit") {
        exitListener = listener;
      }
      return child;
    },
    emitExit(code = 0) {
      child.exitCode = code;
      if (exitListener) {
        const fn = exitListener;
        exitListener = null;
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
} = {}) {
  const existing = new Set(existingPaths);
  const spawnCalls = [];
  const generateCalls = [];
  const removedFiles = [];
  const children = [];
  const hideCalls = [];
  let pidIdx = 0;

  const launcher = new BizhawkLauncher({
    existsSync: (p) => existing.has(p),
    generateConfig: (opts) => {
      generateCalls.push(opts);
    },
    rmSync: (p) => {
      removedFiles.push(String(p));
    },
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      const child = createMockChild(pids[pidIdx++] ?? 9999);
      children.push(child);
      return child;
    },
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

  return { launcher, spawnCalls, generateCalls, removedFiles, children, hideCalls };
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

  it("builds expected args without cores or movie", () => {
    const { launcher, spawnCalls, generateCalls } = createHarness();
    const status = launcher.start(makeBaseOpts());

    assert.equal(generateCalls.length, 0);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, VALID_EXE);
    assert.deepEqual(spawnCalls[0].args, [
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
    assert.match(path.basename(gen.baseCfgPath), /^bizhawk-mcp-base-.+\.ini$/);
    assert.match(path.basename(gen.finalCfgPath), /^bizhawk-mcp-cfg-.+\.ini$/);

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
    const { launcher, children, generateCalls, removedFiles } = createHarness();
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
    assert.deepEqual(removedFiles, [generateCalls[0].baseCfgPath, generateCalls[0].finalCfgPath]);
  });

  it("stop kills running process, cleans temp files, and is idempotent", () => {
    const { launcher, children, generateCalls, removedFiles } = createHarness();
    launcher.start(makeBaseOpts({ cores: { SNES: "BSNES" } }));

    const first = launcher.stop();
    assert.deepEqual(first, { stopped: true, pid: 1001 });
    assert.equal(children[0].killCalls, 1);
    assert.deepEqual(removedFiles, [generateCalls[0].baseCfgPath, generateCalls[0].finalCfgPath]);
    assert.equal(launcher.status().running, false);

    const second = launcher.stop();
    assert.deepEqual(second, { stopped: false, pid: null });
    assert.equal(children[0].killCalls, 1);
  });

  it("restart stops previous process and starts a new one", () => {
    const { launcher, children, spawnCalls } = createHarness({ pids: [1001, 2002] });
    launcher.start(makeBaseOpts());
    const next = launcher.restart(makeBaseOpts({ port: 54321 }));

    assert.equal(children[0].killCalls, 1);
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

    // Late exit from the first child must not reset the restarted child.
    children[0].emitExit(0);
    assert.equal(launcher.status().running, true);
    assert.equal(launcher.status().pid, 2002);
  });

  it("generates temp config with mute: true when requested or BIZHAWK_MUTE=1", () => {
    const { launcher, spawnCalls, generateCalls } = createHarness();
    launcher.start(makeBaseOpts({ mute: true }));
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0].mute, true);
    assert.equal(generateCalls[0].cores, undefined);
    assert.equal(spawnCalls[0].args[0], `--config=${generateCalls[0].finalCfgPath}`);
    launcher.stop();

    const prev = process.env.BIZHAWK_MUTE;
    process.env.BIZHAWK_MUTE = "1";
    try {
      const h2 = createHarness();
      h2.launcher.start(makeBaseOpts());
      assert.equal(h2.generateCalls.length, 1);
      assert.equal(h2.generateCalls[0].mute, true);

      // Explicit mute: false overrides BIZHAWK_MUTE=1.
      const h3 = createHarness();
      h3.launcher.start(makeBaseOpts({ mute: false }));
      assert.equal(h3.generateCalls.length, 0);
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

  it("stops the hider helper on stop() and on child exit", () => {
    const h1 = createHarness();
    h1.launcher.start(makeBaseOpts());
    assert.equal(h1.hideCalls[0].stopCalls, 0);
    h1.launcher.stop();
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

  it("generates temp config with unthrottled: true when requested or BIZHAWK_UNTHROTTLED=1", () => {
    const { launcher, generateCalls } = createHarness();
    launcher.start(makeBaseOpts({ unthrottled: true }));
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0].unthrottled, true);
    launcher.stop();

    const prev = process.env.BIZHAWK_UNTHROTTLED;
    process.env.BIZHAWK_UNTHROTTLED = "1";
    try {
      const h2 = createHarness();
      h2.launcher.start(makeBaseOpts());
      assert.equal(h2.generateCalls.length, 1);
      assert.equal(h2.generateCalls[0].unthrottled, true);

      // Explicit unthrottled: false overrides BIZHAWK_UNTHROTTLED=1.
      const h3 = createHarness();
      h3.launcher.start(makeBaseOpts({ unthrottled: false }));
      assert.equal(h3.generateCalls.length, 0);
    } finally {
      if (prev === undefined) delete process.env.BIZHAWK_UNTHROTTLED;
      else process.env.BIZHAWK_UNTHROTTLED = prev;
    }
  });
});
