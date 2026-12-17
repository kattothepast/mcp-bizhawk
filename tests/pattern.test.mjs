import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseBytePattern, formatPatternResult } from "../dist/pattern.js";
import { SymbolTable } from "../dist/symbols.js";

describe("parseBytePattern", () => {
  it("parses spaced uppercase hex", () => {
    assert.deepEqual(parseBytePattern("A9 00 8D 10 20"), {
      bytes: [0xa9, 0x00, 0x8d, 0x10, 0x20],
      masks: [0xff, 0xff, 0xff, 0xff, 0xff],
    });
  });

  it("parses comma-separated and mixed whitespace/comma patterns", () => {
    assert.deepEqual(parseBytePattern("a9,00,??"), {
      bytes: [0xa9, 0x00, 0x00],
      masks: [0xff, 0xff, 0x00],
    });
    assert.deepEqual(parseBytePattern("  A9, 00 , 8D  "), {
      bytes: [0xa9, 0x00, 0x8d],
      masks: [0xff, 0xff, 0xff],
    });
  });

  it("parses compact contiguous hex", () => {
    assert.deepEqual(parseBytePattern("A9008D????"), {
      bytes: [0xa9, 0x00, 0x8d, 0x00, 0x00],
      masks: [0xff, 0xff, 0xff, 0x00, 0x00],
    });
  });

  it("parses lowercase hex", () => {
    assert.deepEqual(parseBytePattern("deadbeef"), {
      bytes: [0xde, 0xad, 0xbe, 0xef],
      masks: [0xff, 0xff, 0xff, 0xff],
    });
  });

  it("parses ?? and single ? wildcards alongside nibble wildcards ?F and A?", () => {
    assert.deepEqual(parseBytePattern("A9 ?? ? ?F A?"), {
      bytes: [0xa9, 0x00, 0x00, 0x0f, 0xa0],
      masks: [0xff, 0x00, 0x00, 0x0f, 0xf0],
    });
    assert.deepEqual(parseBytePattern("?fa?"), {
      bytes: [0x0f, 0xa0],
      masks: [0x0f, 0xf0],
    });
  });

  it("rejects non-string, empty, and whitespace-only inputs", () => {
    assert.throws(() => parseBytePattern(null), /string/i);
    assert.throws(() => parseBytePattern(undefined), /string/i);
    assert.throws(() => parseBytePattern(""), /empty/i);
    assert.throws(() => parseBytePattern("   \t\n  "), /empty/i);
    assert.throws(() => parseBytePattern(",,,"), /length/i);
  });

  it("rejects odd-length compact hex tokens", () => {
    assert.throws(() => parseBytePattern("A90"), /even/i);
    assert.throws(() => parseBytePattern("A9 008D1"), /even/i);
  });

  it("rejects single hex digit tokens", () => {
    assert.throws(() => parseBytePattern("A"), /single-character/i);
    assert.throws(() => parseBytePattern("A9 B 00"), /single-character/i);
  });

  it("rejects invalid characters", () => {
    assert.throws(() => parseBytePattern("GG"), /invalid/i);
    assert.throws(() => parseBytePattern("A9 ZZ 00"), /invalid/i);
    assert.throws(() => parseBytePattern("A900G1"), /invalid/i);
    assert.throws(() => parseBytePattern("0xA9"), /invalid/i);
  });

  it("accepts 256-byte patterns and rejects patterns over 256 bytes", () => {
    const exact = Array(256).fill("AB").join(" ");
    const parsed = parseBytePattern(exact);
    assert.equal(parsed.bytes.length, 256);
    assert.equal(parsed.masks.length, 256);

    const tooLong = Array(257).fill("AB").join(" ");
    assert.throws(() => parseBytePattern(tooLong), /256/);
  });

  it("rejects all-wildcard patterns", () => {
    assert.throws(() => parseBytePattern("?"), /wildcard/i);
    assert.throws(() => parseBytePattern("??"), /wildcard/i);
    assert.throws(() => parseBytePattern("?? ? ?? ??"), /wildcard/i);
    assert.throws(() => parseBytePattern("????"), /wildcard/i);
  });
});

describe("formatPatternResult", () => {
  it("normalizes Lua empty table {} and applies defaults", () => {
    const parsed = JSON.parse(formatPatternResult({ addresses: {} }));
    assert.deepEqual(parsed, {
      addresses: [],
      count: 0,
      scanned: 0,
      domain: "",
      truncated: false,
    });
  });

  it("preserves provided fields and omits matches when symbols are absent or empty", () => {
    const raw = {
      addresses: [0x008000, 0x008010],
      count: 2,
      scanned: 65536,
      domain: "WRAM",
      truncated: true,
    };
    const withoutSymbols = JSON.parse(formatPatternResult(raw));
    assert.deepEqual(withoutSymbols, raw);
    assert.equal("matches" in withoutSymbols, false);

    const emptySymbols = new SymbolTable();
    const withEmptySymbols = JSON.parse(formatPatternResult(raw, emptySymbols));
    assert.equal("matches" in withEmptySymbols, false);
  });

  it("annotates matches when a populated SymbolTable is provided", () => {
    const symbols = new SymbolTable();
    symbols.loadFromText("00:8000 ResetVector\n00:98AB NMIHandler\n", "test.sym");

    const parsed = JSON.parse(
      formatPatternResult(
        {
          addresses: [0x008000, 0x0098af, 0x00c000],
          scanned: 0x10000,
          domain: "CARTROM",
        },
        symbols,
      ),
    );

    assert.deepEqual(parsed, {
      addresses: [0x008000, 0x0098af, 0x00c000],
      count: 3,
      scanned: 0x10000,
      domain: "CARTROM",
      truncated: false,
      matches: [
        { address: 0x008000, hex: "0x8000", symbol: "ResetVector" },
        { address: 0x0098af, hex: "0x98AF", symbol: "NMIHandler+0x4" },
        { address: 0x00c000, hex: "0xC000", symbol: null },
      ],
    });
  });
});
