import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectSymbolFormat,
  parseCa65Dbg,
  parseFceuxNl,
  parseMesenMlb,
  parseNocashSym,
  parseWlaSym,
  SYMBOL_FORMATS,
  SymbolTable,
} from "../dist/symbols.js";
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
      assert.deepEqual(loadRes, { path: symPath, count: 4, format: "wla" });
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

describe("multi-format symbol parsers and detection", () => {
  it("exports expected SYMBOL_FORMATS", () => {
    assert.deepEqual(SYMBOL_FORMATS, ["auto", "wla", "nocash", "mlb", "dbg", "nl"]);
  });

  it("parseNocashSym parses 8-digit, flat, and banked entries, strips comments, and ignores headers", () => {
    const text = `; Asar --symbols=nocash
[labels]
00008000 Reset
800080C9 FastNMI ; inline comment

00:98AB BankedLabel
7E:0010 GameMode
`;
    assert.deepEqual(parseNocashSym(text), [
      { name: "Reset", address: 0x00008000 },
      { name: "FastNMI", address: 0x800080c9 },
      { name: "BankedLabel", address: 0x0098ab },
      { name: "GameMode", address: 0x7e0010 },
    ]);
  });

  it("parseMesenMlb parses standard, commented, and range entries, skipping comments and empty names", () => {
    const text = `// Mesen label file
# hash comment

SnesPrgRom:008000:Reset
NesPrgRom:C000:NMI:handles vblank:extra
SnesWorkRam:000010-00001F:GameVars:range comment
SnesPrgRom:008100::comment only
SnesPrgRom:008200:
invalidline
SnesPrgRom:ZZZZ:BadAddr
`;
    assert.deepEqual(parseMesenMlb(text), [
      { name: "Reset", address: 0x008000 },
      { name: "NMI", address: 0xc000 },
      { name: "GameVars", address: 0x000010 },
    ]);
  });

  it("parseCa65Dbg parses sym lines with hex and decimal values, skipping imports and incomplete entries", () => {
    const text = `version\tmajor=2,minor=0
file\tid=0,name="main.s",size=123
sym\tid=0,name="Reset",addrsize=absolute,scope=0,val=0x8000,seg=0,type=lab
sym id=1,name="ConstDec",addrsize=zeropage,val=42,type=equ
sym\tid=2,name="Imported",addrsize=absolute,type=imp,val=0x1234
sym\tid=3,name="NoVal",type=lab
sym\tid=4,val=0x9000,type=lab
sym\tid=5,name="",val=0x9001,type=lab
  sym\tid=6,name="Indented",val=0x9002,type=lab
`;
    assert.deepEqual(parseCa65Dbg(text), [
      { name: "Reset", address: 0x8000 },
      { name: "ConstDec", address: 42 },
    ]);
  });

  it("parseFceuxNl parses entries with or without trailing comments, skipping blanks and comments", () => {
    const text = `; FCEUX namelist
// another comment
# hash comment

$8000#Reset#entry point
$C000#NMI
$FFFA#VecNMI#comment#with#hashes
$8100##no name
$8200#
not_a_symbol
`;
    assert.deepEqual(parseFceuxNl(text), [
      { name: "Reset", address: 0x8000 },
      { name: "NMI", address: 0xc000 },
      { name: "VecNMI", address: 0xfffa },
    ]);
  });

  it("detectSymbolFormat inspects extension first, then content heuristics", () => {
    assert.equal(detectSymbolFormat("game.mlb", "00:8000 Wla"), "mlb");
    assert.equal(detectSymbolFormat("GAME.MLB", ""), "mlb");
    assert.equal(detectSymbolFormat("game.dbg", ""), "dbg");
    assert.equal(detectSymbolFormat("game.NL", ""), "nl");

    assert.equal(detectSymbolFormat("game.sym", "[LABELS]\n00008000 Foo\n"), "wla");
    assert.equal(detectSymbolFormat("game.sym", "00:8000 Foo\n"), "wla");
    assert.equal(detectSymbolFormat("game.txt", "sym\tid=0,name=\"Foo\",val=0x8000\n"), "dbg");
    assert.equal(detectSymbolFormat("game.txt", "$8000#Reset#comment\n"), "nl");
    assert.equal(detectSymbolFormat("game.txt", "SnesPrgRom:008000:Reset\n"), "mlb");
    assert.equal(detectSymbolFormat("game.sym", "00008000 Reset\n"), "nocash");
    assert.equal(detectSymbolFormat("game.sym", "; empty file\n"), "wla");
  });

  it("SymbolTable.loadFile auto-detects by extension/content, accepts explicit format, and rejects invalid format", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bh-sym-fmt-"));
    const symbols = new SymbolTable();
    try {
      const mlbPath = path.join(tmp, "game.mlb");
      fs.writeFileSync(mlbPath, "SnesPrgRom:008000:Reset\n");
      assert.deepEqual(symbols.loadFile(mlbPath), { path: mlbPath, count: 1, format: "mlb" });
      assert.equal(symbols.resolve("Reset"), 0x008000);

      const dbgPath = path.join(tmp, "game.dbg");
      fs.writeFileSync(dbgPath, "sym\tid=0,name=\"Main\",val=0x8100,type=lab\n");
      assert.deepEqual(symbols.loadFile(dbgPath), { path: dbgPath, count: 1, format: "dbg" });
      assert.equal(symbols.resolve("Main"), 0x8100);

      const nlPath = path.join(tmp, "game.nl");
      fs.writeFileSync(nlPath, "$C000#NMI#vblank\n");
      assert.deepEqual(symbols.loadFile(nlPath), { path: nlPath, count: 1, format: "nl" });
      assert.equal(symbols.resolve("NMI"), 0xc000);

      const nocashPath = path.join(tmp, "nocash.sym");
      fs.writeFileSync(nocashPath, "00008000 Boot\n");
      assert.deepEqual(symbols.loadFile(nocashPath), { path: nocashPath, count: 1, format: "nocash" });
      assert.equal(symbols.resolve("Boot"), 0x00008000);

      // Explicit format overrides extension
      const overridePath = path.join(tmp, "override.mlb");
      fs.writeFileSync(overridePath, "00008000 BootOverride\n");
      assert.deepEqual(symbols.loadFile(overridePath, "nocash"), { path: overridePath, count: 1, format: "nocash" });
      assert.equal(symbols.resolve("BootOverride"), 0x00008000);

      // Explicit invalid format throws
      assert.throws(() => symbols.loadFile(mlbPath, "bogus"), /Invalid symbol format/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
