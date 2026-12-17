import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleToolCall } from "../dist/tools.js";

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

describe("memory snapshots and filtered breakpoints", () => {
  it("bizhawk_memory_snapshot validates inputs, clamps max_results, and normalizes empty Lua tables", async () => {
    const mock = makeMock((method) => {
      if (method === "snapshot_save") return { name: "base", domain: "WRAM", start: 0, length: 128 };
      if (method === "snapshot_diff") return { name: "base", total_matches: 0, truncated: false, changes: {} };
      if (method === "snapshot_list") return { snapshots: {} };
      if (method === "snapshot_delete") return { deleted: {}, remaining: 0 };
      return {};
    });

    await assert.rejects(() => handleToolCall("bizhawk_memory_snapshot", { action: "bogus" }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_memory_snapshot", { action: "diff" }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_memory_snapshot", { action: "diff", name: "base", mode: "nope" }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_memory_snapshot", { action: "delete" }, mock));
    assert.equal(mock.calls.length, 0);

    await handleToolCall("bizhawk_memory_snapshot", { action: "save", name: "base", domain: "WRAM", start: 0, length: 128 }, mock);
    assert.deepEqual(mock.calls[0], {
      method: "snapshot_save",
      params: { name: "base", domain: "WRAM", start: 0, length: 128 },
    });

    const diffRes = JSON.parse((await handleToolCall("bizhawk_memory_snapshot", {
      action: "diff",
      name: "base",
      mode: "increased",
      max_results: 5000,
    }, mock)).content[0].text);
    assert.deepEqual(mock.calls[1], {
      method: "snapshot_diff",
      params: { name: "base", mode: "increased", max_results: 1000 },
    });
    assert.deepEqual(diffRes.changes, []);

    const listRes = JSON.parse((await handleToolCall("bizhawk_memory_snapshot", { action: "list" }, mock)).content[0].text);
    assert.deepEqual(listRes, { snapshots: [] });

    const delRes = JSON.parse((await handleToolCall("bizhawk_memory_snapshot", { action: "delete", all: true }, mock)).content[0].text);
    assert.deepEqual(delRes, { deleted: [], remaining: 0 });
  });

  it("bizhawk_set_breakpoint validates and forwards value/mask/op filters", async () => {
    const mock = makeMock(() => ({ id: "bp-f", type: "write", address: 0x7e0010, value: 0x07, mask: 0x0f, op: "eq" }));

    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "add", type: "write", address: 0, mask: 0xff }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "add", type: "write", address: 0, op: "ne" }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "add", type: "write", address: 0, value: 1.5 }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "add", type: "write", address: 0, value: 1, op: "bad" }, mock));
    assert.equal(mock.calls.length, 0);

    await handleToolCall("bizhawk_set_breakpoint", {
      action: "add",
      type: "write",
      address: 0x7e0010,
      value: 0x07,
      mask: 0x0f,
      op: "ne",
    }, mock);
    assert.deepEqual(mock.calls[0], {
      method: "add_breakpoint",
      params: {
        type: "write",
        address: 0x7e0010,
        pause_on_hit: true,
        capture_registers: true,
        capture_disasm: false,
        once: false,
        value: 0x07,
        mask: 0x0f,
        op: "ne",
      },
    });
  });
});
