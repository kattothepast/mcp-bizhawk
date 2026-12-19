import { loadLayouts, resolveLayoutGroup } from "./layouts.js";

export const WAIT_OPS = ["eq", "ne", "gt", "lt", "gte", "lte", "changed", "bit_set", "bit_clear"] as const;
export type WaitOp = (typeof WAIT_OPS)[number];

export const WAIT_WIDTHS = ["u8", "u16", "u16le", "u16be", "u32", "u32le", "u32be"] as const;
export type WaitWidth = (typeof WAIT_WIDTHS)[number];

const WAIT_OP_SET = new Set<string>(WAIT_OPS);
const WAIT_WIDTH_SET = new Set<string>(WAIT_WIDTHS);

const MAX_U32 = 0xffffffff;
const MIN_FRAMES = 1;
const MAX_FRAMES = 36000;
const MIN_POLL_INTERVAL = 1;
const MAX_POLL_INTERVAL = 60;

export interface WaitForRpcParams {
  domain?: string;
  address: number;
  width: WaitWidth;
  op: WaitOp;
  value?: number;
  mask?: number;
  max_frames: number;
  poll_interval: number;
  hold_buttons?: Record<string, boolean>;
  player?: number;
  fast?: boolean;
}

export interface BuildWaitForOptions {
  layoutsDir: string;
  validButtons: readonly string[];
  getSystemId: () => Promise<string | null>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v: unknown, name: string): string {
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeInt(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return v;
}

function assertIntInRange(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return v;
}

function parseHoldButtons(
  raw: unknown,
  validButtons: readonly string[],
): Record<string, boolean> {
  const validSet = new Set<string>(validButtons);
  const result: Record<string, boolean> = {};

  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new Error("hold_buttons array must not be empty");
    }
    for (const item of raw) {
      if (typeof item !== "string" || !validSet.has(item)) {
        throw new Error(`Invalid button "${String(item)}" in hold_buttons`);
      }
      result[item] = true;
    }
    return result;
  }

  if (isPlainObject(raw)) {
    const entries = Object.entries(raw);
    if (entries.length === 0) {
      throw new Error("hold_buttons object must have at least one key");
    }
    for (const [btn, pressed] of entries) {
      if (!validSet.has(btn)) {
        throw new Error(`Invalid button "${btn}" in hold_buttons`);
      }
      if (typeof pressed !== "boolean") {
        throw new Error(`hold_buttons["${btn}"] must be a boolean`);
      }
      result[btn] = pressed;
    }
    return result;
  }

  throw new Error("hold_buttons must be a non-empty array of button names or a button-to-boolean map");
}

export async function buildWaitForParams(
  p: Record<string, unknown>,
  opts: BuildWaitForOptions,
): Promise<WaitForRpcParams> {
  const hasRaw = p.address !== undefined;
  const hasLayout = p.layout !== undefined || p.group !== undefined || p.field !== undefined;

  if (hasRaw && hasLayout) {
    throw new Error("Specify either address or layout/group/field, not both");
  }
  if (!hasRaw && !hasLayout) {
    throw new Error("Must specify either address or layout/group/field");
  }

  let domain: string | undefined;
  let address: number;
  let width: WaitWidth;

  if (hasRaw) {
    address = assertNonNegativeInt(p.address, "address");
    if (p.width === undefined) {
      width = "u8";
    } else if (typeof p.width === "string" && WAIT_WIDTH_SET.has(p.width)) {
      width = p.width as WaitWidth;
    } else {
      throw new Error(`width must be one of ${WAIT_WIDTHS.join(", ")} (got ${String(p.width)})`);
    }
    if (p.domain !== undefined) {
      domain = assertNonEmptyString(p.domain, "domain");
    }
  } else {
    const layout = assertNonEmptyString(p.layout, "layout");
    const group = assertNonEmptyString(p.group, "group");
    const field = assertNonEmptyString(p.field, "field");

    const resolved = resolveLayoutGroup(loadLayouts(opts.layoutsDir), layout, group);
    if (resolved.layout.system) {
      const active = await opts.getSystemId();
      if (active !== resolved.layout.system) {
        throw new Error(
          `layout "${layout}" requires system "${resolved.layout.system}", active system is "${active ?? "unknown"}"`,
        );
      }
    }

    const f = resolved.group.fields.find((entry) => entry.name === field);
    if (!f) {
      const available = resolved.group.fields.map((entry) => entry.name);
      const listStr = available.length > 0 ? available.join(", ") : "(none)";
      throw new Error(
        `Unknown field "${field}" in layout "${layout}" group "${group}". Available fields: ${listStr}.`,
      );
    }

    domain = f.domain;
    address = f.address;
    width = f.width;
  }

  if (typeof p.op !== "string" || !WAIT_OP_SET.has(p.op)) {
    throw new Error(`op must be one of ${WAIT_OPS.join(", ")} (got ${String(p.op)})`);
  }
  const op = p.op as WaitOp;

  const mask = p.mask !== undefined ? assertIntInRange(p.mask, "mask", 0, MAX_U32) : undefined;
  const rawValue = p.value !== undefined ? assertIntInRange(p.value, "value", 0, MAX_U32) : undefined;

  let value: number | undefined;
  if (op === "changed") {
    value = undefined;
  } else if (op === "bit_set" || op === "bit_clear") {
    const hasPositiveMask = mask !== undefined && mask > 0;
    const hasPositiveValue = rawValue !== undefined && rawValue > 0;
    if (!hasPositiveMask && !hasPositiveValue) {
      throw new Error(`op "${op}" requires mask or value to be provided and greater than 0`);
    }
    value = rawValue;
  } else {
    if (rawValue === undefined) {
      throw new Error(`op "${op}" requires value`);
    }
    value = rawValue;
  }

  const max_frames = assertIntInRange(p.max_frames, "max_frames", MIN_FRAMES, MAX_FRAMES);
  const poll_interval =
    p.poll_interval === undefined
      ? 1
      : assertIntInRange(p.poll_interval, "poll_interval", MIN_POLL_INTERVAL, MAX_POLL_INTERVAL);

  const hold_buttons =
    p.hold_buttons !== undefined ? parseHoldButtons(p.hold_buttons, opts.validButtons) : undefined;

  let player: number | undefined;
  if (p.player !== undefined) {
    if (typeof p.player !== "number" || !Number.isInteger(p.player) || p.player < 1) {
      throw new Error("player must be an integer >= 1");
    }
    player = p.player;
  }

  const out: WaitForRpcParams = {
    address,
    width,
    op,
    max_frames,
    poll_interval,
  };
  if (domain !== undefined) out.domain = domain;
  if (value !== undefined) out.value = value;
  if (mask !== undefined) out.mask = mask;
  if (hold_buttons !== undefined) out.hold_buttons = hold_buttons;
  if (player !== undefined) out.player = player;
  if (p.fast === true) out.fast = true;

  return out;
}
