import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultLayoutsDir, loadLayouts } from "../dist/layouts.js";
import { MAX_IMAGE_BYTES, handleToolCall } from "../dist/tools.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bizhawk-mcp-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeMockClient({ systemId = null, handler } = {}) {
  const calls = [];
  let cachedSystem = systemId;
  return {
    calls,
    getSystemId() {
      return cachedSystem;
    },
    setSystemId(s) {
      cachedSystem = s;
    },
    async call(method, params = {}) {
      calls.push({ method, params });
      if (!handler) throw new Error(`unexpected call: ${method}`);
      const res = await handler(method, params);
      if (method === "get_info" && res?.system_id) {
        cachedSystem = res.system_id;
      }
      return res;
    },
  };
}

const VALID_LAYOUT = {
  name: "sample_snes",
  description: "Fixture layout",
  system: "SNES",
  groups: {
    link: {
      description: "Player state",
      fields: [
        { name: "hp", domain: "WRAM", address: 0x09c6, width: "u8" },
        { name: "rupees", domain: "WRAM", address: 0x09c8, width: "u16le" },
        { name: "be_word", domain: "WRAM", address: 0x09ca, width: "u16be" },
      ],
    },
    items: {
      description: "Inventory",
      fields: [
        { name: "sword", domain: "WRAM", address: 0x0359, width: "u8" },
      ],
    },
  },
};

describe("layouts and tools", () => {
  it("loads the shipped template.json cleanly", () => {
    const loaded = loadLayouts(defaultLayoutsDir());
    assert.deepEqual(loaded.errors, []);
    const tpl = loaded.layouts.get("template");
    assert.ok(tpl, "template layout should exist");
    assert.equal(tpl.system, undefined);
    assert.deepEqual(Object.keys(tpl.groups), ["demo"]);
    assert.deepEqual(tpl.groups.demo.fields, [
      { name: "first_byte", domain: "WRAM", address: 0, width: "u8" },
    ]);
  });

  it("records bad JSON and schema errors without dropping valid siblings", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify(VALID_LAYOUT));
      fs.writeFileSync(path.join(dir, "broken.json"), "{ not json");
      fs.writeFileSync(
        path.join(dir, "bad_width.json"),
        JSON.stringify({
          name: "bad_w",
          description: "x",
          groups: { g: { description: "x", fields: [{ name: "a", domain: "WRAM", address: 0, width: "u24le" }] } },
        }),
      );
      fs.writeFileSync(
        path.join(dir, "bad_addr.json"),
        JSON.stringify({
          name: "bad_a",
          description: "x",
          groups: { g: { description: "x", fields: [{ name: "a", domain: "WRAM", address: -1, width: "u8" }] } },
        }),
      );

      const mock = makeMockClient();
      const res = await handleToolCall("bizhawk_list_layouts", {}, mock, { layoutsDir: dir });
      assert.equal(mock.calls.length, 0);

      const parsed = JSON.parse(res.content[0].text);
      assert.deepEqual(parsed.layouts, [
        { name: "sample_snes", system: "SNES", groups: ["link", "items"] },
      ]);
      assert.deepEqual(
        parsed.errors.map((e) => e.file).sort(),
        ["bad_addr.json", "bad_width.json", "broken.json"],
      );
      // Addresses are never echoed
      assert.ok(!res.content[0].text.includes("2502"));
    });
  });

  it("observe sends one read_fields in order and omits addresses from response", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify(VALID_LAYOUT));
      const mock = makeMockClient({
        systemId: "SNES",
        handler: (method) => {
          assert.equal(method, "read_fields");
          return { values: [24, 500, 0x1234] };
        },
      });

      const res = await handleToolCall(
        "bizhawk_observe",
        { layout: "sample_snes", group: "link" },
        mock,
        { layoutsDir: dir },
      );

      assert.equal(mock.calls.length, 1);
      assert.equal(mock.calls[0].method, "read_fields");
      assert.deepEqual(mock.calls[0].params, {
        fields: [
          { domain: "WRAM", address: 0x09c6, width: "u8" },
          { domain: "WRAM", address: 0x09c8, width: "u16le" },
          { domain: "WRAM", address: 0x09ca, width: "u16be" },
        ],
      });
      assert.equal(res.content.length, 1);
      assert.deepEqual(JSON.parse(res.content[0].text), {
        fields: { hp: 24, rupees: 500, be_word: 0x1234 },
      });
    });
  });

  it("errors before call on unknown layout, unknown group, and system mismatch", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify(VALID_LAYOUT));
      const mock = makeMockClient({ systemId: "NES" });

      await assert.rejects(
        () => handleToolCall("bizhawk_observe", { layout: "nope", group: "link" }, mock, { layoutsDir: dir }),
        (err) => {
          assert.match(err.message, /sample_snes/);
          return true;
        },
      );
      assert.equal(mock.calls.length, 0);

      await assert.rejects(
        () => handleToolCall("bizhawk_observe", { layout: "sample_snes", group: "nope" }, mock, { layoutsDir: dir }),
        (err) => {
          assert.match(err.message, /link/);
          assert.match(err.message, /items/);
          return true;
        },
      );
      assert.equal(mock.calls.length, 0);

      await assert.rejects(
        () => handleToolCall("bizhawk_observe", { layout: "sample_snes", group: "link" }, mock, { layoutsDir: dir }),
        (err) => {
          assert.match(err.message, /SNES/);
          assert.match(err.message, /NES/);
          return true;
        },
      );
      assert.equal(mock.calls.length, 0);
    });
  });

  it("fetches get_info when systemId is uncached and aborts before read_fields on mismatch", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify(VALID_LAYOUT));
      const mock = makeMockClient({
        systemId: null,
        handler: (method) => {
          if (method === "get_info") return { system_id: "GEN" };
          throw new Error(`should not call ${method}`);
        },
      });

      await assert.rejects(
        () => handleToolCall("bizhawk_observe", { layout: "sample_snes", group: "link" }, mock, { layoutsDir: dir }),
        (err) => {
          assert.match(err.message, /SNES/);
          assert.match(err.message, /GEN/);
          return true;
        },
      );
      assert.deepEqual(mock.calls.map((c) => c.method), ["get_info"]);
    });
  });

  it("handles valid, missing, and oversize PNGs in observe without dropping fields", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify(VALID_LAYOUT));
      const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      let createdPaths = [];

      // 1. Valid PNG
      const mockOk = makeMockClient({
        systemId: "SNES",
        handler: (_m, params) => {
          fs.writeFileSync(params.screenshot_path, tinyPng);
          createdPaths.push(params.screenshot_path);
          return { values: [1, 2, 3] };
        },
      });
      const resOk = await handleToolCall(
        "bizhawk_observe",
        { layout: "sample_snes", group: "link", screenshot: true },
        mockOk,
        { layoutsDir: dir },
      );
      assert.equal(resOk.content.length, 2);
      assert.deepEqual(JSON.parse(resOk.content[0].text).fields, { hp: 1, rupees: 2, be_word: 3 });
      assert.equal(resOk.content[1].type, "image");
      assert.equal(resOk.content[1].mimeType, "image/png");
      assert.equal(resOk.content[1].data, tinyPng.toString("base64"));

      // 2. Missing PNG
      const mockMissing = makeMockClient({
        systemId: "SNES",
        handler: () => ({ values: [4, 5, 6] }),
      });
      const resMissing = await handleToolCall(
        "bizhawk_observe",
        { layout: "sample_snes", group: "link", screenshot: true },
        mockMissing,
        { layoutsDir: dir },
      );
      assert.equal(resMissing.content.length, 1);
      const parsedMissing = JSON.parse(resMissing.content[0].text);
      assert.deepEqual(parsedMissing.fields, { hp: 4, rupees: 5, be_word: 6 });
      assert.ok(parsedMissing.screenshot_error);

      // 3. Oversize PNG
      const mockBig = makeMockClient({
        systemId: "SNES",
        handler: (_m, params) => {
          fs.writeFileSync(params.screenshot_path, Buffer.alloc(MAX_IMAGE_BYTES + 1));
          createdPaths.push(params.screenshot_path);
          return { values: [7, 8, 9] };
        },
      });
      const resBig = await handleToolCall(
        "bizhawk_observe",
        { layout: "sample_snes", group: "link", screenshot: true },
        mockBig,
        { layoutsDir: dir },
      );
      assert.equal(resBig.content.length, 1);
      const parsedBig = JSON.parse(resBig.content[0].text);
      assert.deepEqual(parsedBig.fields, { hp: 7, rupees: 8, be_word: 9 });
      assert.match(parsedBig.screenshot_error, /1572864/);

      for (const p of createdPaths) fs.rmSync(p, { force: true });
    });
  });

  it("bizhawk_screenshot defaults path to tmpdir, inlines small PNG, and omits oversize PNG", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = Buffer.from([1, 2, 3, 4]);
      let savedDefault;
      const mockDefault = makeMockClient({
        handler: (_m, params) => {
          assert.ok(params.path.startsWith(os.tmpdir()));
          fs.writeFileSync(params.path, tinyPng);
          savedDefault = params.path;
          return params.path;
        },
      });
      const resDefault = await handleToolCall("bizhawk_screenshot", {}, mockDefault);
      assert.equal(resDefault.content.length, 2);
      assert.equal(resDefault.content[1].type, "image");
      assert.equal(resDefault.content[1].data, tinyPng.toString("base64"));
      fs.rmSync(savedDefault, { force: true });

      const bigPath = path.join(dir, "big.png");
      const mockBig = makeMockClient({
        handler: (_m, params) => {
          fs.writeFileSync(params.path, Buffer.alloc(MAX_IMAGE_BYTES + 1));
          return params.path;
        },
      });
      const resBig = await handleToolCall("bizhawk_screenshot", { path: bigPath }, mockBig);
      assert.equal(resBig.content.length, 1);
      assert.match(resBig.content[0].text, /Image omitted/);
    });
  });

  it("loads the shipped alttpr.json layout with all 6 groups and zero errors", () => {
    const loaded = loadLayouts(defaultLayoutsDir());
    assert.deepEqual(loaded.errors, []);
    const alttpr = loaded.layouts.get("alttpr");
    assert.ok(alttpr, "alttpr layout should exist");
    assert.equal(alttpr.system, "SNES");
    assert.deepEqual(Object.keys(alttpr.groups), ["core", "link", "vitals", "items", "equipment", "progress"]);
    assert.equal(alttpr.groups.items.fields.length, 20);
  });

  it("bizhawk_write_layout validates fields, width range, and system before writing", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify(VALID_LAYOUT));
      const mock = makeMockClient({ systemId: "SNES", handler: () => ({ written: 2 }) });

      await assert.rejects(
        () => handleToolCall("bizhawk_write_layout", { layout: "sample_snes", group: "link", values: {} }, mock, { layoutsDir: dir }),
        /at least one field/i,
      );
      await assert.rejects(
        () => handleToolCall("bizhawk_write_layout", { layout: "sample_snes", group: "link", values: { nope: 1 } }, mock, { layoutsDir: dir }),
        /hp.*rupees.*be_word/,
      );
      await assert.rejects(
        () => handleToolCall("bizhawk_write_layout", { layout: "sample_snes", group: "link", values: { hp: 300 } }, mock, { layoutsDir: dir }),
        /0\.\.255/,
      );
      await assert.rejects(
        () => handleToolCall("bizhawk_write_layout", { layout: "sample_snes", group: "link", values: { rupees: -1 } }, mock, { layoutsDir: dir }),
        /0\.\.65535/,
      );
      assert.equal(mock.calls.length, 0);

      const nesMock = makeMockClient({ systemId: "NES" });
      await assert.rejects(
        () => handleToolCall("bizhawk_write_layout", { layout: "sample_snes", group: "link", values: { hp: 24 } }, nesMock, { layoutsDir: dir }),
        /SNES.*NES/,
      );
      assert.equal(nesMock.calls.length, 0);

      const res = await handleToolCall(
        "bizhawk_write_layout",
        { layout: "sample_snes", group: "link", values: { hp: 24, rupees: 999 } },
        mock,
        { layoutsDir: dir },
      );
      assert.equal(mock.calls.length, 1);
      assert.deepEqual(mock.calls[0], {
        method: "write_fields",
        params: {
          writes: [
            { domain: "WRAM", address: 0x09c6, width: "u8", value: 24 },
            { domain: "WRAM", address: 0x09c8, width: "u16le", value: 999 },
          ],
        },
      });
      assert.deepEqual(JSON.parse(res.content[0].text), { written: { hp: 24, rupees: 999 } });
    });
  });
});
