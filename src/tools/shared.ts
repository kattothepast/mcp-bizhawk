import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BizhawkLauncher } from "../launcher.js";
import type { SymbolTable } from "../symbols.js";

export const MAX_IMAGE_BYTES = 1_572_864;

export const DEFAULT_LUA_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "lua",
  "bridge.lua",
);

export interface ToolOptions {
  layoutsDir?: string;
  symbols?: SymbolTable;
  launcher?: BizhawkLauncher;
  luaPath?: string;
}

export interface BizhawkClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  getSystemId(): string | null;
  setSystemId?(id: string | null): void;
  getAddress?(): { host: string; port: number } | null;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

export type ToolResult = { content: ContentBlock[] };

export interface ToolContext {
  bh: BizhawkClient;
  opts: ToolOptions;
  layoutsDir: string;
  symbols: SymbolTable;
}

export const VALID_BUTTONS = [
  "A", "B", "X", "Y",                 // Face buttons
  "Up", "Down", "Left", "Right",      // D-pad
  "Start", "Select",                  // System
  "L", "R", "L1", "R1", "L2", "R2", "L3", "R3", // Shoulders/triggers/sticks
  "C", "Z", "C-Up", "C-Down", "C-Left", "C-Right",  // N64
  "Mode",                             // Genesis 6-button
];

// ──────────────────────────────────────────────────────────────────────────────
// Tool descriptions are written to the TDQS rubric (Glama's Tool Definition
// Quality Score). Each description covers, in order:
//
//   • PURPOSE — one clear action sentence.
//   • USAGE — when to use this vs sibling tools (read8 vs read16 vs read_range,
//     write* vs load_state, frame_advance vs unpause, etc.).
//   • BEHAVIOR — side effects, error conditions, destructive notes. Reads say
//     "no side effects — pure read." Writes say "DESTRUCTIVE: overwrites".
//     Every tool documents the failure mode it can return (unknown domain,
//     out-of-range address, oversize range, missing capability, etc.).
//   • RETURNS — exact shape of the success output.
//
// Each parameter has a `description` that adds context the schema can't
// (interactions, examples, units, alignment requirements).
// ──────────────────────────────────────────────────────────────────────────────

export const DOMAIN_PARAM_DESC =
  "Optional case-sensitive memory domain name. Omit to use BizHawk's currently selected domain " +
  "(see bizhawk_get_info → current_memory_domain). Discover available names with " +
  "bizhawk_list_memory_domains; they vary per system (WRAM on SNES, RAM on NES, RDRAM on N64, " +
  "68K RAM on Genesis, MainRAM on PSX, EWRAM/IWRAM on GBA). Returns an error if the name doesn't " +
  "match any domain on the loaded core.";

export function ok(text: string): ToolResult {
  return { content: [{ type: "text" as const, text }] };
}

export function tempScreenshotPath(prefix = "bizhawk-screenshot"): string {
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`);
}

export function readInlinePng(
  filePath: string,
): { image?: { type: "image"; data: string; mimeType: "image/png" }; error?: string } {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_IMAGE_BYTES) {
      return {
        error: `screenshot at ${filePath} is ${stat.size} bytes, exceeding the ${MAX_IMAGE_BYTES}-byte inline cap`,
      };
    }
    const bytes = fs.readFileSync(filePath);
    return {
      image: {
        type: "image",
        data: bytes.toString("base64"),
        mimeType: "image/png",
      },
    };
  } catch (err) {
    return {
      error: `failed to read screenshot at ${filePath}: ${(err as Error).message}`,
    };
  }
}

export function fmtHex(n: unknown): string {
  if (typeof n !== "number") return String(n);
  return `${n} (0x${n.toString(16).toUpperCase()})`;
}

export function addrHex(n: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;
}
