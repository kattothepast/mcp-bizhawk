import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatFieldValue, loadLayouts } from "../dist/layouts.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bizhawk-mcp-format-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeField(overrides = {}) {
  return {
    name: "f",
    domain: "WRAM",
    address: 0,
    width: "u8",
    ...overrides,
  };
}

function writeLayout(dir, file, field, name = "test_layout") {
  fs.writeFileSync(
    path.join(dir, file),
    JSON.stringify({
      name,
      description: "test",
      groups: {
        g: {
          description: "group",
          fields: [field],
        },
      },
    }),
  );
}

describe("formatFieldValue", () => {
  it("returns raw value unchanged when no formatting options are set", () => {
    assert.equal(formatFieldValue(makeField({ width: "u8" }), 0xff), 0xff);
    assert.equal(formatFieldValue(makeField({ width: "u16le" }), 0x8000), 0x8000);
    assert.equal(formatFieldValue(makeField({ width: "u32le" }), 0xffffffff), 0xffffffff);
  });

  it("interprets signed values across u8, u16le, and u32le", () => {
    assert.equal(formatFieldValue(makeField({ width: "u8", signed: true }), 0x7f), 127);
    assert.equal(formatFieldValue(makeField({ width: "u8", signed: true }), 0x80), -128);
    assert.equal(formatFieldValue(makeField({ width: "u8", signed: true }), 0xff), -1);

    assert.equal(formatFieldValue(makeField({ width: "u16le", signed: true }), 0x8000), -32768);
    assert.equal(formatFieldValue(makeField({ width: "u16le", signed: true }), 0x7fff), 32767);

    assert.equal(formatFieldValue(makeField({ width: "u32le", signed: true }), 0xffffffff), -1);
    assert.equal(formatFieldValue(makeField({ width: "u32le", signed: true }), 0x80000000), -2147483648);
  });

  it("formats hex values with width-based padding and negative signed prefix", () => {
    assert.equal(formatFieldValue(makeField({ width: "u8", hex: true }), 0x0a), "0x0A");
    assert.equal(formatFieldValue(makeField({ width: "u16be", hex: true }), 0x12b), "0x012B");
    assert.equal(formatFieldValue(makeField({ width: "u32le", hex: true }), 0xdeadbeef), "0xDEADBEEF");
    assert.equal(formatFieldValue(makeField({ width: "u32le", hex: true }), 0x01), "0x00000001");

    assert.equal(formatFieldValue(makeField({ width: "u8", signed: true, hex: true }), 0xff), "-0x01");
    assert.equal(formatFieldValue(makeField({ width: "u8", signed: true, hex: true }), 0x80), "-0x80");
    assert.equal(formatFieldValue(makeField({ width: "u8", signed: true, hex: true }), 0x05), "0x05");
    assert.equal(formatFieldValue(makeField({ width: "u32le", signed: true, hex: true }), 0x80000000), "-0x80000000");
  });

  it("formats enum values with matched labels and null when unmatched", () => {
    const field = makeField({
      width: "u8",
      enum: { "0": "None", "1": "Fighter", "4": "Golden" },
    });
    assert.deepEqual(formatFieldValue(field, 1), { raw: 1, label: "Fighter" });
    assert.deepEqual(formatFieldValue(field, 2), { raw: 2, label: null });

    const signedEnum = makeField({
      width: "u8",
      signed: true,
      enum: { "-1": "Invalid", "1": "One" },
    });
    assert.deepEqual(formatFieldValue(signedEnum, 0xff), { raw: -1, label: "Invalid" });

    const signedRawFallback = makeField({
      width: "u8",
      signed: true,
      enum: { "255": "Sentinel" },
    });
    assert.deepEqual(formatFieldValue(signedRawFallback, 0xff), { raw: -1, label: "Sentinel" });
  });

  it("formats bitfield flags sorted by bit index, empty flags, and bitfield with hex", () => {
    const field = makeField({
      width: "u16le",
      bitfield: {
        "10": "BitTen",
        "0": "A",
        "2": "C",
        "1": "B",
      },
    });
    assert.deepEqual(formatFieldValue(field, 0b10000000101), {
      raw: 0b10000000101,
      flags: ["A", "C", "BitTen"],
    });
    assert.deepEqual(formatFieldValue(field, 0), {
      raw: 0,
      flags: [],
    });

    const hexBitfield = makeField({
      width: "u8",
      hex: true,
      bitfield: {
        "7": "High",
        "0": "Low",
      },
    });
    assert.deepEqual(formatFieldValue(hexBitfield, 0x81), {
      raw: "0x81",
      flags: ["Low", "High"],
    });

    const u32Bitfield = makeField({
      width: "u32le",
      hex: true,
      bitfield: {
        "31": "Top",
      },
    });
    assert.deepEqual(formatFieldValue(u32Bitfield, 0x80000000), {
      raw: "0x80000000",
      flags: ["Top"],
    });
  });
});

describe("loadLayouts field formatting validation", () => {
  it("loads valid formatting metadata and omits unspecified optional keys", async () => {
    await withTempDir((dir) => {
      writeLayout(
        dir,
        "plain.json",
        makeField({ name: "plain" }),
        "plain",
      );
      writeLayout(
        dir,
        "formatted.json",
        makeField({
          name: "flags",
          width: "u16be",
          hex: true,
          signed: false,
          enum: { "0": "Off" },
          bitfield: { "0": "LSB", "15": "MSB" },
        }),
        "formatted",
      );

      const loaded = loadLayouts(dir);
      assert.deepEqual(loaded.errors, []);
      assert.deepEqual(loaded.layouts.get("plain").groups.g.fields[0], {
        name: "plain",
        domain: "WRAM",
        address: 0,
        width: "u8",
      });
      assert.deepEqual(loaded.layouts.get("formatted").groups.g.fields[0], {
        name: "flags",
        domain: "WRAM",
        address: 0,
        width: "u16be",
        signed: false,
        hex: true,
        enum: { "0": "Off" },
        bitfield: { "0": "LSB", "15": "MSB" },
      });
    });
  });

  it("rejects invalid signed, hex, enum, bitfield, and signed+bitfield combinations", async () => {
    const invalidCases = [
      ["bad_signed.json", makeField({ signed: "yes" })],
      ["bad_hex.json", makeField({ hex: 1 })],
      ["bad_enum_type.json", makeField({ enum: ["a", "b"] })],
      ["bad_enum_val.json", makeField({ enum: { "0": 123 } })],
      ["bad_bf_type.json", makeField({ bitfield: "0:A" })],
      ["bad_bf_range_u8.json", makeField({ width: "u8", bitfield: { "8": "TooHigh" } })],
      ["bad_bf_range_u16.json", makeField({ width: "u16le", bitfield: { "16": "TooHigh" } })],
      ["bad_bf_range_u32.json", makeField({ width: "u32le", bitfield: { "32": "TooHigh" } })],
      ["bad_bf_key_neg.json", makeField({ bitfield: { "-1": "Neg" } })],
      ["bad_bf_key_pad.json", makeField({ bitfield: { "01": "Padded" } })],
      ["bad_bf_key_nan.json", makeField({ bitfield: { foo: "Bad" } })],
      ["bad_bf_empty_val.json", makeField({ bitfield: { "0": "" } })],
      ["bad_bf_signed.json", makeField({ signed: true, bitfield: { "0": "Flag" } })],
    ];

    await withTempDir((dir) => {
      for (const [file, field] of invalidCases) {
        writeLayout(dir, file, field, file.replace(".json", ""));
      }

      const loaded = loadLayouts(dir);
      assert.equal(loaded.layouts.size, 0);
      assert.deepEqual(
        loaded.errors.map((e) => e.file).sort(),
        invalidCases.map(([file]) => file).sort(),
      );
    });
  });
});
