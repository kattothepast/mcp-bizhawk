import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseWlaSym, SymbolTable } from "../dist/symbols.js";
import { handleToolCall } from "../dist/tools.js";

const SAMPLE_SYM = `; WLA-DX / Asar symbol file
[header]
ignore me

[labels]
00:98AB ALTTPR_NMI ; FastROM trampoline
80:80C9 Vanilla_NMI
7E:0010 GameMode
008000 ResetVector

[definitions]
00:1234 NotALabel
`;

function makeMock(handler) {
  const calls = [];
  return {
    calls,
    getSystemId: () => "SNES",
    async call(method, params = {}) {
      calls.push({ method, params });
      return handler ? handler(method, params) : {};
    },
  };
}

describe("WLA-DX symbols", () => {
  it("parses [labels] banked and flat entries, strips comments, and ignores other sections", () => {
    const entries = parseWlaSym(SAMPLE_SYM);
    assert.deepEqual(entries, [
      { name: "ALTTPR_NMI", address: 0x0098ab },
      { name: "Vanilla_NMI", address: 0x8080c9 },
      { name: "GameMode", address: 0x7e0010 },
      { name: "ResetVector", address: 0x008000 },
    ]);
  });

  it("supports headerless .sym files before any [section]", () => {
    const entries = parseWlaSym("00:8000 Start\n01:9000 Helper\n[comments]\n00:8000 note");
    assert.deepEqual(entries, [
      { name: "Start", address: 0x008000 },
      { name: "Helper", address: 0x019000 },
    ]);
  });

  it("loads via bizhawk_symbols, looks up by name/address, and clears", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bh-sym-"));
    const symPath = path.join(tmp, "test.sym");
    fs.writeFileSync(symPath, SAMPLE_SYM);
    const symbols = new SymbolTable();
    const mock = makeMock();

    try {
      const loadRes = JSON.parse((await handleToolCall("bizhawk_symbols", { action: "load", path: symPath }, mock, { symbols })).content[0].text);
      assert.deepEqual(loadRes, { path: symPath, count: 4 });
      assert.equal(mock.calls.length, 0);

      const byName = JSON.parse((await handleToolCall("bizhawk_symbols", { action: "lookup", query: "nmi" }, mock, { symbols })).content[0].text);
      assert.deepEqual(byName.matches.map((m) => m.name), ["ALTTPR_NMI", "Vanilla_NMI"]);

      const exact = JSON.parse((await handleToolCall("bizhawk_symbols", { action: "lookup", address: 0x0098ab }, mock, { symbols })).content[0].text);
      assert.deepEqual(exact.matches, [{ name: "ALTTPR_NMI", address: 0x0098ab, offset: 0 }]);

      const near = JSON.parse((await handleToolCall("bizhawk_symbols", { action: "lookup", address: 0x0098af }, mock, { symbols })).content[0].text);
      assert.deepEqual(near.matches, [{ name: "ALTTPR_NMI", address: 0x0098ab, offset: 4 }]);

      const far = JSON.parse((await handleToolCall("bizhawk_symbols", { action: "lookup", address: 0x00a000 }, mock, { symbols })).content[0].text);
      assert.deepEqual(far.matches, []);

      await handleToolCall("bizhawk_symbols", { action: "clear" }, mock, { symbols });
      const status = JSON.parse((await handleToolCall("bizhawk_symbols", { action: "status" }, mock, { symbols })).content[0].text);
      assert.deepEqual(status, { path: null, count: 0 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("integrates with disassemble, set_breakpoint, and get_breakpoint_hits", async () => {
    const symbols = new SymbolTable();
    symbols.loadFromText(SAMPLE_SYM, "mem.sym");

    const mock = makeMock((method) => {
      if (method === "disassemble") {
        return {
          instructions: [
            { address: 0x0098ab, disasm: "jmp $8080C9", length: 4 },
            { address: 0x0098af, disasm: "nop", length: 1 },
          ],
        };
      }
      if (method === "add_breakpoint") return { id: "bp-1", address: 0x0098ab };
      if (method === "get_breakpoint_hits") {
        return {
          hits: [
            { id: "bp-1", addr: 0x0098ab, frame: 10 },
            { id: "bp-2", addr: 0x0098ad, frame: 11 },
          ],
          dropped: 0,
          remaining: 0,
        };
      }
      return {};
    });

    const dis = JSON.parse((await handleToolCall("bizhawk_disassemble", { symbol: "ALTTPR_NMI", count: 2 }, mock, { symbols })).content[0].text);
    assert.equal(mock.calls[0].params.address, 0x0098ab);
    assert.equal(dis.instructions[0].symbol, "ALTTPR_NMI");
    assert.equal(dis.instructions[1].symbol, undefined);

    await handleToolCall("bizhawk_set_breakpoint", { action: "add", type: "exec", symbol: "Vanilla_NMI" }, mock, { symbols });
    assert.equal(mock.calls[1].params.address, 0x8080c9);

    const hits = JSON.parse((await handleToolCall("bizhawk_get_breakpoint_hits", {}, mock, { symbols })).content[0].text);
    assert.equal(hits.hits[0].symbol, "ALTTPR_NMI");
    assert.equal(hits.hits[1].symbol, "ALTTPR_NMI+0x2");

    await assert.rejects(
      () => handleToolCall("bizhawk_disassemble", { symbol: "ALTTPR_NM" }, mock, { symbols }),
      /ALTTPR_NMI/,
    );
  });
});
