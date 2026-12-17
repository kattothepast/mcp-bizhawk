import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_WIDTHS = ["u8", "u16le", "u16be", "u32le", "u32be"] as const;
export type FieldWidth = (typeof VALID_WIDTHS)[number];

const WIDTH_SET = new Set<string>(VALID_WIDTHS);

export interface LayoutField {
  name: string;
  domain: string;
  address: number;
  width: FieldWidth;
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
  return {
    name: raw.name,
    domain: raw.domain,
    address: raw.address,
    width: raw.width as FieldWidth,
  };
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
