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

describe("Milestone 2 debug tools", () => {
  it("bizhawk_get_registers forwards optional names filter and returns cycles", async () => {
    const mock = makeMock(() => ({ registers: { A: 0x12, PC: 0x8000 }, cycles: 12345 }));
    const res = await handleToolCall("bizhawk_get_registers", { names: ["A", "PC"] }, mock);
    assert.deepEqual(mock.calls, [{ method: "get_registers", params: { names: ["A", "PC"] } }]);
    assert.deepEqual(JSON.parse(res.content[0].text), {
      registers: { A: 0x12, PC: 0x8000 },
      cycles: 12345,
    });
  });

  it("bizhawk_set_register forwards name and value", async () => {
    const mock = makeMock(() => ({ name: "A", value: 0x42 }));
    const res = await handleToolCall("bizhawk_set_register", { name: "A", value: 0x42 }, mock);
    assert.deepEqual(mock.calls, [{ method: "set_register", params: { name: "A", value: 0x42 } }]);
    assert.deepEqual(JSON.parse(res.content[0].text), { name: "A", value: 0x42 });
  });

  it("bizhawk_disassemble clamps count to 1..64 and normalizes empty Lua object", async () => {
    const mock = makeMock(() => ({ instructions: {} }));
    const res = await handleToolCall("bizhawk_disassemble", { address: 0x8000, count: 999 }, mock);
    assert.deepEqual(mock.calls, [{ method: "disassemble", params: { address: 0x8000, count: 64 } }]);
    assert.deepEqual(JSON.parse(res.content[0].text), { instructions: [] });

    await handleToolCall("bizhawk_disassemble", { address: 0x8000, count: 0, domain: "CARTROM" }, mock);
    assert.deepEqual(mock.calls[1], {
      method: "disassemble",
      params: { address: 0x8000, count: 1, domain: "CARTROM" },
    });
  });

  it("bizhawk_set_breakpoint validates params before calling Lua", async () => {
    const mock = makeMock();
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "bogus" }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "add", address: 0 }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "add", type: "exec", address: -5 }, mock));
    await assert.rejects(() => handleToolCall("bizhawk_set_breakpoint", { action: "remove" }, mock));
    assert.equal(mock.calls.length, 0);
  });

  it("bizhawk_set_breakpoint add and remove forward defaults and normalize empty removed", async () => {
    const mock = makeMock((method) => {
      if (method === "add_breakpoint") return { id: "bp-1", type: "exec", address: 0x8000 };
      if (method === "remove_breakpoint") return { removed: {}, remaining: 0 };
      return {};
    });

    const addRes = await handleToolCall(
      "bizhawk_set_breakpoint",
      { action: "add", type: "exec", address: 0x8000, once: true },
      mock,
    );
    assert.deepEqual(mock.calls[0], {
      method: "add_breakpoint",
      params: {
        type: "exec",
        address: 0x8000,
        pause_on_hit: true,
        capture_registers: true,
        capture_disasm: false,
        once: true,
      },
    });
    assert.equal(JSON.parse(addRes.content[0].text).id, "bp-1");

    const remRes = await handleToolCall(
      "bizhawk_set_breakpoint",
      { action: "remove", all: true },
      mock,
    );
    assert.deepEqual(mock.calls[1], { method: "remove_breakpoint", params: { all: true } });
    assert.deepEqual(JSON.parse(remRes.content[0].text), { removed: [], remaining: 0 });
  });

  it("bizhawk_list_breakpoints and bizhawk_get_breakpoint_hits normalize empty Lua tables and clamp limit", async () => {
    const mock = makeMock((method) => {
      if (method === "list_breakpoints") return { breakpoints: {}, scopes: {} };
      if (method === "get_breakpoint_hits") return { hits: {}, dropped: 2, remaining: 0 };
      return {};
    });

    const listRes = await handleToolCall("bizhawk_list_breakpoints", {}, mock);
    assert.deepEqual(JSON.parse(listRes.content[0].text), { breakpoints: [], scopes: [] });

    const hitsRes = await handleToolCall("bizhawk_get_breakpoint_hits", { limit: 500, clear: false }, mock);
    assert.deepEqual(mock.calls[1], {
      method: "get_breakpoint_hits",
      params: { limit: 200, clear: false },
    });
    assert.deepEqual(JSON.parse(hitsRes.content[0].text), { hits: [], dropped: 2, remaining: 0 });
  });
});
