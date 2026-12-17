import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BizhawkServer } from "../dist/bizhawk.js";
import { SymbolTable } from "../dist/symbols.js";
import { handleToolCall } from "../dist/tools.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LAYOUTS_DIR = path.resolve(HERE, "..", "layouts");

function makeMock(handler, initialSystemId = "SNES") {
  const calls = [];
  let systemId = initialSystemId;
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
  };
  return { client, calls };
}

test("BizhawkServer.getTimeoutForCall scales wait_for timeout above base", () => {
  const server = new BizhawkServer({ timeoutMs: 10000 });
  assert.equal(server.getTimeoutForCall("wait_for", { max_frames: 10 }), 10000);
  assert.equal(server.getTimeoutForCall("wait_for", { max_frames: 500 }), 26000);
  assert.equal(server.getTimeoutForCall("ping"), 10000);
});

test("bizhawk_scan_pattern forwards params, normalizes {}, and annotates symbols", async () => {
  const { client, calls } = makeMock((method) => {
    assert.equal(method, "scan_pattern");
    return {
      addresses: {}, // Lua empty table
      count: 0,
      scanned: 0x2000,
      domain: "CARTROM",
      truncated: false,
    };
  });

  const emptyRes = JSON.parse(
    (
      await handleToolCall(
        "bizhawk_scan_pattern",
        {
          pattern: "A9 ?? 8D ?F",
          domain: "CARTROM",
          start: 0x100,
          length: 0x2000,
          max_results: 50,
        },
        client,
      )
    ).content[0].text,
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    method: "scan_pattern",
    params: {
      bytes: [0xa9, 0x00, 0x8d, 0x0f],
      masks: [0xff, 0x00, 0xff, 0x0f],
      domain: "CARTROM",
      start: 0x100,
      length: 0x2000,
      max_results: 50,
    },
  });
  assert.deepEqual(emptyRes, {
    addresses: [],
    count: 0,
    scanned: 0x2000,
    domain: "CARTROM",
    truncated: false,
  });

  const symbols = new SymbolTable();
  symbols.loadFromText("00:8000 MainLoop\n00:8100 ReadJoypad\n");

  const { client: matchClient } = makeMock((method) => {
    assert.equal(method, "scan_pattern");
    return {
      addresses: [0x8000, 0x8004, 0x9000],
      count: 3,
      scanned: 0x2000,
      domain: "CARTROM",
      truncated: false,
    };
  });

  const matchRes = JSON.parse(
    (
      await handleToolCall(
        "bizhawk_scan_pattern",
        { pattern: "A9 00", domain: "CARTROM" },
        matchClient,
        { symbols },
      )
    ).content[0].text,
  );

  assert.deepEqual(matchRes.addresses, [0x8000, 0x8004, 0x9000]);
  assert.deepEqual(matchRes.matches, [
    { address: 0x8000, hex: "0x8000", symbol: "MainLoop" },
    { address: 0x8004, hex: "0x8004", symbol: "MainLoop+0x4" },
    { address: 0x9000, hex: "0x9000", symbol: null },
  ]);
});

test("bizhawk_wait_for fetches get_info when systemId is null and forwards resolved layout field", async () => {
  const { client, calls } = makeMock((method) => {
    if (method === "get_info") return { system_id: "SNES" };
    if (method === "wait_for") return { matched: true, frames_elapsed: 4, value: 7 };
    throw new Error(`unexpected ${method}`);
  }, null);

  const res = JSON.parse(
    (
      await handleToolCall(
        "bizhawk_wait_for",
        {
          layout: "alttpr",
          group: "core",
          field: "module",
          op: "changed",
          max_frames: 60,
          poll_interval: 2,
        },
        client,
        { layoutsDir: LAYOUTS_DIR },
      )
    ).content[0].text,
  );

  assert.deepEqual(res, { matched: true, frames_elapsed: 4, value: 7 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "get_info");
  assert.deepEqual(calls[1], {
    method: "wait_for",
    params: {
      domain: "WRAM",
      address: 16,
      width: "u8",
      op: "changed",
      max_frames: 60,
      poll_interval: 2,
    },
  });
});

test("bizhawk_wait_for aborts before calling wait_for on system mismatch", async () => {
  const { client, calls } = makeMock((method) => {
    if (method === "get_info") return { system_id: "NES" };
    throw new Error(`unexpected ${method}`);
  }, null);

  await assert.rejects(
    () =>
      handleToolCall(
        "bizhawk_wait_for",
        {
          layout: "alttpr",
          group: "core",
          field: "module",
          op: "eq",
          value: 7,
          max_frames: 60,
        },
        client,
        { layoutsDir: LAYOUTS_DIR },
      ),
    /requires system "SNES".*active system is "NES"/,
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "get_info");
});
