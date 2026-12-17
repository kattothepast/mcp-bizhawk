import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_WIDTHS = ["u8", "u16le", "u16be", "u32le", "u32be"] as const;
export type FieldWidth = (typeof VALID_WIDTHS)[number];

const WIDTH_SET = new Set<string>(VALID_WIDTHS);

const WIDTH_BITS: Record<FieldWidth, number> = {
  u8: 8,
  u16le: 16,
  u16be: 16,
  u32le: 32,
  u32be: 32,
};

const BIT_KEY_RE = /^(0|[1-9][0-9]*)$/;

export interface LayoutField {
  name: string;
  domain: string;
  address: number;
  width: FieldWidth;
  signed?: boolean;
  hex?: boolean;
  enum?: Record<string, string>;
  bitfield?: Record<string, string>;
}

export interface LayoutGroup {
  description: string;
  fields: LayoutField[];
}

export interface LayoutDef {
  name: string;
  description: string;
  system?: string;
  groups: Record<string, LayoutGroup>;
}

export interface LayoutLoadError {
  file: string;
  message: string;
}

export interface LayoutLoadResult {
  layouts: Map<string, LayoutDef>;
  errors: LayoutLoadError[];
}

export function defaultLayoutsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "layouts");
}

export function getLayoutsDir(): string {
  return process.env.BIZHAWK_LAYOUTS || defaultLayoutsDir();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseField(raw: unknown, groupName: string, idx: number): LayoutField {
  if (!isPlainObject(raw)) {
    throw new Error(`group "${groupName}" field[${idx}] must be an object`);
  }
  if (typeof raw.name !== "string" || raw.name.length === 0) {
    throw new Error(`group "${groupName}" field[${idx}].name must be a non-empty string`);
  }
  if (typeof raw.domain !== "string" || raw.domain.length === 0) {
    throw new Error(`group "${groupName}" field "${raw.name}".domain must be a non-empty string`);
  }
  if (typeof raw.address !== "number" || !Number.isInteger(raw.address) || raw.address < 0) {
    throw new Error(`group "${groupName}" field "${raw.name}".address must be a non-negative integer`);
  }
  if (typeof raw.width !== "string" || !WIDTH_SET.has(raw.width)) {
    throw new Error(
      `group "${groupName}" field "${raw.name}".width must be one of ${VALID_WIDTHS.join(", ")} (got ${String(raw.width)})`,
    );
  }
  const width = raw.width as FieldWidth;
  if (raw.signed !== undefined && typeof raw.signed !== "boolean") {
    throw new Error(`group "${groupName}" field "${raw.name}".signed, when set, must be a boolean`);
  }
  if (raw.hex !== undefined && typeof raw.hex !== "boolean") {
    throw new Error(`group "${groupName}" field "${raw.name}".hex, when set, must be a boolean`);
  }

  let enumMap: Record<string, string> | undefined;
  if (raw.enum !== undefined) {
    if (!isPlainObject(raw.enum)) {
      throw new Error(`group "${groupName}" field "${raw.name}".enum, when set, must be an object`);
    }
    enumMap = {};
    for (const [k, v] of Object.entries(raw.enum)) {
      if (typeof v !== "string") {
        throw new Error(`group "${groupName}" field "${raw.name}".enum["${k}"] must be a string`);
      }
      enumMap[k] = v;
    }
  }

  let bitfieldMap: Record<string, string> | undefined;
  if (raw.bitfield !== undefined) {
    if (!isPlainObject(raw.bitfield)) {
      throw new Error(`group "${groupName}" field "${raw.name}".bitfield, when set, must be an object`);
    }
    if (raw.signed === true) {
      throw new Error(`group "${groupName}" field "${raw.name}" cannot combine bitfield with signed: true`);
    }
    const bits = WIDTH_BITS[width];
    bitfieldMap = {};
    for (const [k, v] of Object.entries(raw.bitfield)) {
      if (!BIT_KEY_RE.test(k)) {
        throw new Error(
          `group "${groupName}" field "${raw.name}".bitfield key "${k}" must be an integer string in 0..${bits - 1}`,
        );
      }
      const bit = Number(k);
      if (bit > 31 || bit >= bits) {
        throw new Error(
          `group "${groupName}" field "${raw.name}".bitfield key "${k}" is out of range for ${width} (0..${bits - 1})`,
        );
      }
      if (typeof v !== "string" || v.length === 0) {
        throw new Error(`group "${groupName}" field "${raw.name}".bitfield["${k}"] must be a non-empty string`);
      }
      bitfieldMap[k] = v;
    }
  }

  return {
    name: raw.name,
    domain: raw.domain,
    address: raw.address,
    width,
    ...(raw.signed !== undefined ? { signed: raw.signed } : {}),
    ...(raw.hex !== undefined ? { hex: raw.hex } : {}),
    ...(enumMap !== undefined ? { enum: enumMap } : {}),
    ...(bitfieldMap !== undefined ? { bitfield: bitfieldMap } : {}),
  };
}

export function formatFieldValue(field: LayoutField, raw: number): unknown {
  if (!field.signed && !field.hex && !field.enum && !field.bitfield) {
    return raw;
  }

  const bits = WIDTH_BITS[field.width];
  const hexDigits = bits / 4;

  let val = raw;
  if (field.signed) {
    const signBit = 2 ** (bits - 1);
    const mod = 2 ** bits;
    val = raw >= signBit ? raw - mod : raw;
  }

  if (field.bitfield) {
    const flags = Object.entries(field.bitfield)
      .map(([k, label]) => [Number(k), label] as const)
      .sort((a, b) => a[0] - b[0])
      .filter(([bit]) => ((raw >>> bit) & 1) === 1)
      .map(([, label]) => label);
    return field.hex
      ? { raw: "0x" + (raw >>> 0).toString(16).toUpperCase().padStart(hexDigits, "0"), flags }
      : { raw, flags };
  }

  if (field.enum) {
    const valKey = String(val);
    const rawKey = String(raw);
    let label: string | null = null;
    if (Object.prototype.hasOwnProperty.call(field.enum, valKey)) {
      label = field.enum[valKey];
    } else if (rawKey !== valKey && Object.prototype.hasOwnProperty.call(field.enum, rawKey)) {
      label = field.enum[rawKey];
    }
    return { raw: val, label };
  }

  if (field.hex) {
    if (field.signed && val < 0) {
      return "-0x" + Math.abs(val).toString(16).toUpperCase().padStart(hexDigits, "0");
    }
    return "0x" + (val >>> 0).toString(16).toUpperCase().padStart(hexDigits, "0");
  }

  return val;
}

function parseLayout(raw: unknown): LayoutDef {
  if (!isPlainObject(raw)) {
    throw new Error("layout root must be a JSON object");
  }
  if (typeof raw.name !== "string" || raw.name.length === 0) {
    throw new Error("layout.name must be a non-empty string");
  }
  if (typeof raw.description !== "string") {
    throw new Error("layout.description must be a string");
  }
  if (raw.system !== undefined && (typeof raw.system !== "string" || raw.system.length === 0)) {
    throw new Error("layout.system, when set, must be a non-empty string");
  }
  if (!isPlainObject(raw.groups)) {
    throw new Error("layout.groups must be an object");
  }

  const groups: Record<string, LayoutGroup> = {};
  for (const [groupName, rawGroup] of Object.entries(raw.groups)) {
    if (!isPlainObject(rawGroup)) {
      throw new Error(`group "${groupName}" must be an object`);
    }
    if (typeof rawGroup.description !== "string") {
      throw new Error(`group "${groupName}".description must be a string`);
    }
    if (!Array.isArray(rawGroup.fields)) {
      throw new Error(`group "${groupName}".fields must be an array`);
    }
    const fields = rawGroup.fields.map((f, idx) => parseField(f, groupName, idx));
    groups[groupName] = { description: rawGroup.description, fields };
  }

  return {
    name: raw.name,
    description: raw.description,
    ...(raw.system !== undefined ? { system: raw.system } : {}),
    groups,
  };
}

export function loadLayouts(dir: string = getLayoutsDir()): LayoutLoadResult {
  const layouts = new Map<string, LayoutDef>();
  const errors: LayoutLoadError[] = [];

  if (!fs.existsSync(dir)) {
    return { layouts, errors };
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    errors.push({ file: dir, message: (err as Error).message });
    return { layouts, errors };
  }

  for (const file of entries) {
    const fullPath = path.join(dir, file);
    try {
      const text = fs.readFileSync(fullPath, "utf8");
      const parsed: unknown = JSON.parse(text);
      const def = parseLayout(parsed);
      if (layouts.has(def.name)) {
        errors.push({ file, message: `duplicate layout name "${def.name}"` });
        continue;
      }
      layouts.set(def.name, def);
    } catch (err) {
      errors.push({ file, message: (err as Error).message });
    }
  }

  return { layouts, errors };
}

export function resolveLayoutGroup(
  loaded: LayoutLoadResult,
  layoutName: string,
  groupName: string,
): { layout: LayoutDef; group: LayoutGroup } {
  const layout = loaded.layouts.get(layoutName);
  if (!layout) {
    const available = Array.from(loaded.layouts.keys());
    const listStr = available.length > 0 ? available.join(", ") : "(none)";
    const errNote = loaded.errors.length > 0
      ? ` Failed files: ${loaded.errors.map((e) => e.file).join(", ")}.`
      : "";
    throw new Error(`Unknown layout "${layoutName}". Loaded layouts: ${listStr}.${errNote}`);
  }

  const group = Object.prototype.hasOwnProperty.call(layout.groups, groupName)
    ? layout.groups[groupName]
    : undefined;
  if (!group) {
    const available = Object.keys(layout.groups);
    const listStr = available.length > 0 ? available.join(", ") : "(none)";
    throw new Error(`Unknown group "${groupName}" in layout "${layoutName}". Available groups: ${listStr}.`);
  }

  return { layout, group };
}
