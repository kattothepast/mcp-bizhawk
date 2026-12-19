import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { formatFieldValue, loadLayouts } from "../dist/layouts.js";
import { handleToolCall } from "../dist/tools.js";

function makeMock(handler) {
  const calls = [];
  let systemId = "SNES";
  const client = {
    async call(method, params) {
      calls.push({ method, params });
      return handler(method, params);
    },
    getSystemId() {
      return systemId;
    },
    setSystemId(id) {
      systemId = id;
    },
    getAddress() {
      return { host: "127.0.0.1", port: 8766 };
    },
  };
  return { client, calls };
}

describe("Milestone 8 features", () => {
  it("bizhawk_observe returns plain unsigned numbers when raw: true", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m8-layout-"));
    try {
      fs.writeFileSync(
        path.join(dir, "fmt.json"),
        JSON.stringify({
          name: "fmt",
          description: "test",
          system: "SNES",
          groups: {
            g: {
              description: "g",
              fields: [
                { name: "mode", domain: "WRAM", address: 0, width: "u8", enum: { "7": "Dungeon" } },
                { name: "flags", domain: "WRAM", address: 1, width: "u8", hex: true, bitfield: { "0": "A", "2": "C" } },
              ],
            },
          },
        }),
      );
      const { client } = makeMock(() => ({ values: [7, 5] }));
      const formatted = JSON.parse(
        (await handleToolCall("bizhawk_observe", { layout: "fmt", group: "g" }, client, { layoutsDir: dir })).content[0].text,
      );
      assert.deepEqual(formatted.fields.mode, { raw: 7, label: "Dungeon" });
      assert.deepEqual(formatted.fields.flags, { raw: "0x05", flags: ["A", "C"] });

      const raw = JSON.parse(
        (await handleToolCall("bizhawk_observe", { layout: "fmt", group: "g", raw: true }, client, { layoutsDir: dir })).content[0].text,
      );
      assert.deepEqual(raw.fields, { mode: 7, flags: 5 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bizhawk_launch with wait_ready: true polls ping until ready", async () => {
    let pings = 0;
    const { client } = makeMock((method) => {
      assert.equal(method, "ping");
      pings += 1;
      if (pings < 2) throw new Error("not ready");
      return { pong: true };
    });
    const launcher = {
      start() {
        return { running: true, pid: 1234, rom: "game.sfc", exe: "EmuHawk.exe", cores: null };
      },
      async stop() {
        return { stopped: true, pid: 1234 };
      },
      async restart() {
        return this.start();
      },
      status() {
        return { running: true, pid: 1234, rom: "game.sfc", exe: "EmuHawk.exe", cores: null };
      },
    };
    const res = JSON.parse(
      (await handleToolCall("bizhawk_launch", { action: "start", rom: "game.sfc", wait_ready: true, timeout_ms: 5000 }, client, { launcher })).content[0].text,
    );
    assert.equal(res.ready, true);
    assert.equal(res.pid, 1234);
    assert.ok(pings >= 2);
  });

  it("bizhawk_launch with wait_ready: true stops launcher on timeout", async () => {
    const { client } = makeMock(() => {
      throw new Error("not ready");
    });
    let stopped = false;
    const launcher = {
      start() {
        return { running: true, pid: 9999, rom: "game.sfc", exe: "EmuHawk.exe", cores: null };
      },
      async stop() {
        stopped = true;
        return { stopped: true, pid: 9999 };
      },
      async restart() {
        return this.start();
      },
      status() {
        return { running: !stopped, pid: stopped ? null : 9999, rom: "game.sfc", exe: "EmuHawk.exe", cores: null };
      },
    };
    await assert.rejects(
      () => handleToolCall("bizhawk_launch", { action: "start", rom: "game.sfc", wait_ready: true, timeout_ms: 1000 }, client, { launcher }),
      /did not become ready within 1000ms/,
    );
    assert.equal(stopped, true);
  });

  it("bizhawk_close_rom calls close_rom and clears cached systemId", async () => {
    const { client, calls } = makeMock((method) => {
      assert.equal(method, "close_rom");
      return { closed: true };
    });
    const res = JSON.parse((await handleToolCall("bizhawk_close_rom", {}, client)).content[0].text);
    assert.deepEqual(res, { closed: true });
    assert.equal(client.getSystemId(), null);
    assert.equal(calls.length, 1);
  });

  it("enriched alttpr.json formats module, direction, pendants, and crystals", () => {
    const loaded = loadLayouts("C:\\Users\\cody\\Projects\\bizhawk-mcp\\mcp\\layouts");
    assert.equal(loaded.errors.length, 0);
    const alttpr = loaded.layouts.get("alttpr");
    const mod = alttpr.groups.core.fields.find((f) => f.name === "module");
    const dir = alttpr.groups.link.fields.find((f) => f.name === "direction");
    const pend = alttpr.groups.progress.fields.find((f) => f.name === "pendants");
    const crys = alttpr.groups.progress.fields.find((f) => f.name === "crystals");
    assert.deepEqual(formatFieldValue(mod, 9), { raw: 9, label: "Overworld" });
    assert.deepEqual(formatFieldValue(dir, 2), { raw: 2, label: "Down" });
    assert.deepEqual(formatFieldValue(pend, 0b101), { raw: "0x05", flags: ["Power (Red)", "Courage (Green)"] });
    assert.deepEqual(formatFieldValue(crys, 0b0000011), { raw: "0x03", flags: ["Misery Mire (6)", "Dark Palace (1)"] });
  });
});
