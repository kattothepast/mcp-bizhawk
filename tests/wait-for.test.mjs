import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWaitForParams } from "../dist/wait-for.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LAYOUTS_DIR = path.resolve(HERE, "..", "layouts");
const VALID_BUTTONS = ["Up", "Down", "Left", "Right", "A", "B", "X", "Y", "Start", "Select"];

function makeOpts(overrides = {}) {
  return {
    layoutsDir: LAYOUTS_DIR,
    validButtons: VALID_BUTTONS,
    getSystemId: async () => "SNES",
    ...overrides,
  };
}

describe("buildWaitForParams", () => {
  it("resolves raw address with defaults and omits undefined keys", async () => {
    const res = await buildWaitForParams(
      { address: 0x0010, op: "eq", value: 7, max_frames: 60 },
      makeOpts(),
    );
    assert.deepEqual(res, {
      address: 0x0010,
      width: "u8",
      op: "eq",
      value: 7,
      max_frames: 60,
      poll_interval: 1,
    });
    assert.equal("domain" in res, false);
    assert.equal("mask" in res, false);
    assert.equal("hold_buttons" in res, false);
    assert.equal("player" in res, false);
  });

  it("resolves raw address with custom width, domain, mask, poll_interval, and player", async () => {
    const res = await buildWaitForParams(
      {
        address: 0,
        width: "u16be",
        domain: "WRAM",
        op: "gte",
        value: 100,
        mask: 0xffff,
        max_frames: 36000,
        poll_interval: 60,
        player: 2,
      },
      makeOpts(),
    );
    assert.deepEqual(res, {
      domain: "WRAM",
      address: 0,
      width: "u16be",
      op: "gte",
      value: 100,
      mask: 0xffff,
      max_frames: 36000,
      poll_interval: 60,
      player: 2,
    });
  });

  it("rejects invalid raw address, domain, width, and player", async () => {
    await assert.rejects(
      () => buildWaitForParams({ address: -1, op: "changed", max_frames: 10 }, makeOpts()),
      /address/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 1.5, op: "changed", max_frames: 10 }, makeOpts()),
      /address/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, domain: "", op: "changed", max_frames: 10 }, makeOpts()),
      /domain/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, width: "u64", op: "changed", max_frames: 10 }, makeOpts()),
      /width/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, player: 0 }, makeOpts()),
      /player/,
    );
  });

  it("resolves layout field using shipped alttpr layout when system matches", async () => {
    const res = await buildWaitForParams(
      { layout: "alttpr", group: "core", field: "room_id", op: "eq", value: 0x00a0, max_frames: 120 },
      makeOpts({ getSystemId: async () => "SNES" }),
    );
    assert.deepEqual(res, {
      domain: "WRAM",
      address: 160,
      width: "u16le",
      op: "eq",
      value: 0x00a0,
      max_frames: 120,
      poll_interval: 1,
    });
  });

  it("resolves layout without system requirement without calling getSystemId", async () => {
    let called = false;
    const res = await buildWaitForParams(
      { layout: "template", group: "demo", field: "first_byte", op: "changed", max_frames: 10 },
      makeOpts({
        getSystemId: async () => {
          called = true;
          return null;
        },
      }),
    );
    assert.equal(called, false);
    assert.deepEqual(res, {
      domain: "WRAM",
      address: 0,
      width: "u8",
      op: "changed",
      max_frames: 10,
      poll_interval: 1,
    });
  });

  it("rejects layout on system mismatch naming both systems", async () => {
    await assert.rejects(
      () =>
        buildWaitForParams(
          { layout: "alttpr", group: "core", field: "module", op: "changed", max_frames: 10 },
          makeOpts({ getSystemId: async () => "NES" }),
        ),
      /layout "alttpr" requires system "SNES", active system is "NES"/,
    );
    await assert.rejects(
      () =>
        buildWaitForParams(
          { layout: "alttpr", group: "core", field: "module", op: "changed", max_frames: 10 },
          makeOpts({ getSystemId: async () => null }),
        ),
      /layout "alttpr" requires system "SNES", active system is "unknown"/,
    );
  });

  it("rejects unknown layout field listing available fields", async () => {
    await assert.rejects(
      () =>
        buildWaitForParams(
          { layout: "alttpr", group: "core", field: "nope", op: "changed", max_frames: 10 },
          makeOpts(),
        ),
      (err) => {
        assert.match(err.message, /nope/);
        assert.match(err.message, /module/);
        assert.match(err.message, /room_id/);
        return true;
      },
    );
  });

  it("enforces mutual exclusion between raw address and layout/group/field", async () => {
    await assert.rejects(
      () => buildWaitForParams({ op: "changed", max_frames: 10 }, makeOpts()),
      /address.*layout/,
    );
    await assert.rejects(
      () =>
        buildWaitForParams(
          { address: 16, layout: "alttpr", group: "core", field: "module", op: "changed", max_frames: 10 },
          makeOpts(),
        ),
      /not both/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 16, layout: "alttpr", op: "changed", max_frames: 10 }, makeOpts()),
      /not both/,
    );
    await assert.rejects(
      () => buildWaitForParams({ layout: "alttpr", op: "changed", max_frames: 10 }, makeOpts()),
      /group/,
    );
    await assert.rejects(
      () => buildWaitForParams({ layout: "alttpr", group: "core", op: "changed", max_frames: 10 }, makeOpts()),
      /field/,
    );
    await assert.rejects(
      () => buildWaitForParams({ group: "core", field: "module", op: "changed", max_frames: 10 }, makeOpts()),
      /layout/,
    );
  });

  it("rejects invalid op", async () => {
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "approx", value: 1, max_frames: 10 }, makeOpts()),
      /op/,
    );
  });

  it("handles changed without value and omits value if supplied", async () => {
    const withoutVal = await buildWaitForParams(
      { address: 0, op: "changed", max_frames: 10 },
      makeOpts(),
    );
    assert.equal("value" in withoutVal, false);

    const withVal = await buildWaitForParams(
      { address: 0, op: "changed", value: 5, max_frames: 10 },
      makeOpts(),
    );
    assert.equal("value" in withVal, false);
  });

  it("requires value for comparison ops", async () => {
    for (const op of ["eq", "ne", "gt", "lt", "gte", "lte"]) {
      await assert.rejects(
        () => buildWaitForParams({ address: 0, op, max_frames: 10 }, makeOpts()),
        /value/,
      );
    }
  });

  it("validates bit_set and bit_clear with mask, value, zero, or neither", async () => {
    for (const op of ["bit_set", "bit_clear"]) {
      const withMask = await buildWaitForParams(
        { address: 0, op, mask: 0x04, max_frames: 10 },
        makeOpts(),
      );
      assert.equal(withMask.mask, 0x04);
      assert.equal("value" in withMask, false);

      const withValue = await buildWaitForParams(
        { address: 0, op, value: 0x08, max_frames: 10 },
        makeOpts(),
      );
      assert.equal(withValue.value, 0x08);
      assert.equal("mask" in withValue, false);

      await assert.rejects(
        () => buildWaitForParams({ address: 0, op, max_frames: 10 }, makeOpts()),
        /mask or value/,
      );
      await assert.rejects(
        () => buildWaitForParams({ address: 0, op, mask: 0, value: 0, max_frames: 10 }, makeOpts()),
        /mask or value/,
      );
    }
  });

  it("rejects out-of-range value and mask", async () => {
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "eq", value: -1, max_frames: 10 }, makeOpts()),
      /value/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "eq", value: 0x1_0000_0000, max_frames: 10 }, makeOpts()),
      /value/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", mask: 0x1_0000_0000, max_frames: 10 }, makeOpts()),
      /mask/,
    );
  });

  it("enforces max_frames and poll_interval bounds", async () => {
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 0 }, makeOpts()),
      /max_frames/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 36001 }, makeOpts()),
      /max_frames/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 1.5 }, makeOpts()),
      /max_frames/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed" }, makeOpts()),
      /max_frames/,
    );

    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, poll_interval: 0 }, makeOpts()),
      /poll_interval/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, poll_interval: 61 }, makeOpts()),
      /poll_interval/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, poll_interval: 2.5 }, makeOpts()),
      /poll_interval/,
    );
  });

  it("validates hold_buttons as array, object, empty, or invalid", async () => {
    const fromArr = await buildWaitForParams(
      { address: 0, op: "changed", max_frames: 10, hold_buttons: ["A", "Right"] },
      makeOpts(),
    );
    assert.deepEqual(fromArr.hold_buttons, { A: true, Right: true });

    const fromObj = await buildWaitForParams(
      { address: 0, op: "changed", max_frames: 10, hold_buttons: { A: true, B: false } },
      makeOpts(),
    );
    assert.deepEqual(fromObj.hold_buttons, { A: true, B: false });

    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, hold_buttons: [] }, makeOpts()),
      /empty/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, hold_buttons: {} }, makeOpts()),
      /at least one/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, hold_buttons: ["Turbo"] }, makeOpts()),
      /Invalid button/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, hold_buttons: { Turbo: true } }, makeOpts()),
      /Invalid button/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, hold_buttons: { A: 1 } }, makeOpts()),
      /boolean/,
    );
    await assert.rejects(
      () => buildWaitForParams({ address: 0, op: "changed", max_frames: 10, hold_buttons: "A" }, makeOpts()),
      /hold_buttons/,
    );
  });
});
