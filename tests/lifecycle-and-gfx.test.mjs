import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
  };
  return { client, calls };
}

test("bizhawk_mem_state save, load, list (normalizes {}), delete", async () => {
  const { client, calls } = makeMock((method, params) => {
    if (method === "mem_state_save") return { name: params?.name ?? "state-1", frame: 42 };
    if (method === "mem_state_load") return { name: params.name, frame: 42 };
    if (method === "mem_state_list") return { states: {} }; // Lua empty table
    if (method === "mem_state_delete") return { deleted: {}, remaining: 0 };
    throw new Error(`unexpected ${method}`);
  });

  const saved = JSON.parse((await handleToolCall("bizhawk_mem_state", { action: "save", name: "boss" }, client)).content[0].text);
  assert.deepEqual(saved, { name: "boss", frame: 42 });

  const loaded = JSON.parse((await handleToolCall("bizhawk_mem_state", { action: "load", name: "boss" }, client)).content[0].text);
  assert.deepEqual(loaded, { name: "boss", frame: 42 });

  const listed = JSON.parse((await handleToolCall("bizhawk_mem_state", { action: "list" }, client)).content[0].text);
  assert.deepEqual(listed, { states: [] });

  const deleted = JSON.parse((await handleToolCall("bizhawk_mem_state", { action: "delete", all: true }, client)).content[0].text);
  assert.deepEqual(deleted, { deleted: [], remaining: 0 });

  assert.equal(calls.length, 4);
  await assert.rejects(() => handleToolCall("bizhawk_mem_state", { action: "load" }, client), /requires 'name'/);
  await assert.rejects(() => handleToolCall("bizhawk_mem_state", { action: "delete" }, client), /requires 'name' or 'all: true'/);
});

test("bizhawk_layers get and set validates booleans and forwards payload", async () => {
  const { client, calls } = makeMock((method, params) => {
    if (method === "layers_get") return { system: "SNES", layers: { bg1: true, obj1: true } };
    if (method === "layers_set") return { system: "SNES", layers: { bg1: false, obj1: true } };
    throw new Error(`unexpected ${method}`);
  });

  const got = JSON.parse((await handleToolCall("bizhawk_layers", { action: "get" }, client)).content[0].text);
  assert.equal(got.system, "SNES");
  assert.equal(got.layers.bg1, true);

  const set = JSON.parse((await handleToolCall("bizhawk_layers", { action: "set", layers: { bg1: false } }, client)).content[0].text);
  assert.equal(set.layers.bg1, false);
  assert.deepEqual(calls[1].params, { layers: { bg1: false } });

  await assert.rejects(() => handleToolCall("bizhawk_layers", { action: "set", layers: {} }, client), /at least one/);
  await assert.rejects(() => handleToolCall("bizhawk_layers", { action: "set", layers: { bg1: "no" } }, client), /boolean/);
  assert.equal(calls.length, 2);
});

test("bizhawk_load_rom rejects missing file locally and updates cached systemId on success", async () => {
  const { client, calls } = makeMock((method) => {
    assert.equal(method, "load_rom");
    return { system_id: "NES", rom_name: "smb", framecount: 0, paused: true };
  });

  await assert.rejects(
    () => handleToolCall("bizhawk_load_rom", { path: path.join(os.tmpdir(), "definitely-does-not-exist-12345.sfc") }, client),
    /ROM file not found/,
  );
  assert.equal(calls.length, 0);

  const tmpRom = path.join(os.tmpdir(), `bizhawk-test-${Date.now()}.nes`);
  fs.writeFileSync(tmpRom, Buffer.alloc(16));
  try {
    const res = JSON.parse((await handleToolCall("bizhawk_load_rom", { path: tmpRom }, client)).content[0].text);
    assert.equal(res.system_id, "NES");
    assert.equal(res.paused, true);
    assert.equal(client.getSystemId(), "NES");
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(tmpRom, { force: true });
  }
});

test("bizhawk_get_info appends core hint when debug_supported is false", async () => {
  const { client } = makeMock(() => ({
    system_id: "SNES",
    rom_name: "alttpr",
    framecount: 10,
    paused: true,
    debug_supported: false,
  }));
  const text = (await handleToolCall("bizhawk_get_info", {}, client)).content[0].text;
  assert.match(text, /BSNESv115\+/);

  const { client: nesClient } = makeMock(() => ({
    system_id: "NES",
    rom_name: "smb",
    framecount: 0,
    paused: true,
    debug_supported: false,
  }));
  const nesText = (await handleToolCall("bizhawk_get_info", {}, nesClient)).content[0].text;
  assert.match(nesText, /NesHawk/);

  const { client: okClient } = makeMock(() => ({
    system_id: "SNES",
    rom_name: "alttpr",
    framecount: 10,
    paused: true,
    debug_supported: true,
  }));
  const okText = (await handleToolCall("bizhawk_get_info", {}, okClient)).content[0].text;
  assert.doesNotMatch(okText, /lacks debug interfaces/);
});
