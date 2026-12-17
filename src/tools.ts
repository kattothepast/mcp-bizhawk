import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { BizhawkServer } from "./bizhawk.js";
import { BizhawkLauncher } from "./launcher.js";
import { formatFieldValue, getLayoutsDir, loadLayouts, resolveLayoutGroup } from "./layouts.js";
import { formatPatternResult, parseBytePattern } from "./pattern.js";
import { defaultSymbols, SYMBOL_FORMATS, SymbolTable, type SymbolFormat } from "./symbols.js";
import { buildWaitForParams, WAIT_OPS, WAIT_WIDTHS } from "./wait-for.js";

export const MAX_IMAGE_BYTES = 1_572_864;

const DEFAULT_LUA_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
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

const VALID_BUTTONS = [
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

const DOMAIN_PARAM_DESC =
  "Optional case-sensitive memory domain name. Omit to use BizHawk's currently selected domain " +
  "(see bizhawk_get_info → current_memory_domain). Discover available names with " +
  "bizhawk_list_memory_domains; they vary per system (WRAM on SNES, RAM on NES, RDRAM on N64, " +
  "68K RAM on Genesis, MainRAM on PSX, EWRAM/IWRAM on GBA). Returns an error if the name doesn't " +
  "match any domain on the loaded core.";

const ADDRESS_PARAM_DESC = (widthBytes: number) =>
  `Byte offset within the chosen memory domain. Per-domain offsets are 0-based and INDEPENDENT ` +
  `of system bus addresses (e.g. SNES WRAM uses 0x09C6, NOT 0x7E09C6). Reads ${widthBytes} ` +
  `consecutive byte${widthBytes === 1 ? "" : "s"} starting here. Returns an error if address < 0 ` +
  `or address + ${widthBytes} exceeds the domain's size.`;

const TOOLS: Tool[] = [
  // ── Connectivity & introspection ────────────────────────────────────────

  {
    name: "bizhawk_ping",
    description:
      "PURPOSE: Verify that the BizHawk Lua bridge is connected and responding to RPC over the TCP socket. " +
      "USAGE: Call this once at start-of-session before issuing other tool calls; if it succeeds, every other tool will work. " +
      "BEHAVIOR: No side effects — pure liveness probe. Times out after ~10 seconds with a clear error if BizHawk isn't running, isn't pointed at the right host:port, or hasn't loaded lua/bridge.lua via Tools → Lua Console. " +
      "RETURNS: The literal string 'pong' on success.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_get_info",
    description:
      "PURPOSE: Get the loaded ROM's name and hash, current frame count, the list of available memory domains, the active default domain (the one used when 'domain' is omitted on read/write tool calls), and the bridge's capability map (which optional emu/client/savestate/joypad/memory methods this BizHawk build exposes). " +
      "USAGE: Call after bizhawk_ping to learn what system is loaded and which optional features are available; before any memory tool call to confirm the active domain and avoid silent reads from the wrong address space; before pause / unpause / reset / screenshot / save_state to check the corresponding `capabilities.*` flag. " +
      "BEHAVIOR: No side effects — pure read of emulator metadata. Returns 'unavailable' for fields the loaded core doesn't expose (rom_name when no ROM is loaded, framecount on cores without emu.framecount, etc.). " +
      "RETURNS: Multi-line text with ROM, ROM hash, framecount, memory_domains list, active domain, and a list of any missing capabilities for this build.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_list_memory_domains",
    description:
      "PURPOSE: List the memory domains available on the loaded core (e.g. 'WRAM', 'CARTRAM', 'VRAM', 'System Bus' on SNES; 'RAM', 'PPU', 'OAM' on NES). " +
      "USAGE: Call before any memory r/w tool when you don't know the domain layout for the loaded system. The returned names are exactly what to pass as the `domain` parameter on bizhawk_read*/write* tools (case-sensitive). " +
      "BEHAVIOR: No side effects — pure read. Returns an error if the loaded BizHawk core doesn't implement memory.getmemorydomainlist (extremely rare). " +
      "RETURNS: Newline-formatted list of domain names, one per line.",
    inputSchema: { type: "object", properties: {} },
  },

  // ── Memory reads ────────────────────────────────────────────────────────

  {
    name: "bizhawk_read8",
    description:
      "PURPOSE: Read an unsigned 8-bit byte from emulator memory at the given address. " +
      "USAGE: Use for single-byte status flags, counters, and 8-bit fields. For 16- or 32-bit values use bizhawk_read16/read32 (one call instead of multi-byte assembly); for spans of more than ~4 bytes use bizhawk_read_range (one round-trip instead of N frame-latency hops). " +
      "BEHAVIOR: No side effects — pure read. Reads work the same way whether emulation is paused or running. Returns an error if the named domain doesn't exist, the address is out of range for the domain, or the loaded core doesn't expose memory.read_u8. " +
      "RETURNS: Single line 'ADDR_HEX: VAL_DEC (0xVAL_HEX)', e.g. '0x09C6: 99 (0x63)'.",
    inputSchema: {
      type: "object",
      required: ["address"],
      properties: {
        address: { type: "integer", minimum: 0, description: ADDRESS_PARAM_DESC(1) },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_read16",
    description:
      "PURPOSE: Read an unsigned 16-bit little-endian value from emulator memory at the given address. " +
      "USAGE: Use for 16-bit fields (most game-state values: HP, score, coordinates). For single bytes use bizhawk_read8; for 32-bit values use bizhawk_read32; for non-aligned spans or big-endian fields use bizhawk_read_range and decode the bytes yourself (this tool always interprets bytes as little-endian regardless of the target system's native endianness). " +
      "BEHAVIOR: No side effects — pure read. Reads two consecutive bytes (low byte at `address`, high byte at `address+1`) and combines them as little-endian. Returns an error if the named domain doesn't exist, address+2 exceeds domain size, or the core doesn't expose memory.read_u16_le. " +
      "RETURNS: Single line 'ADDR_HEX: VAL_DEC (0xVAL_HEX)'.",
    inputSchema: {
      type: "object",
      required: ["address"],
      properties: {
        address: { type: "integer", minimum: 0, description: ADDRESS_PARAM_DESC(2) },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_read32",
    description:
      "PURPOSE: Read an unsigned 32-bit little-endian value from emulator memory at the given address. " +
      "USAGE: Use for 32-bit fields (timestamps, large counters, pointers on 32-bit systems, RGBA colors). For 8/16-bit reads use bizhawk_read8/read16; for big-endian or unaligned multi-word reads use bizhawk_read_range and decode yourself. " +
      "BEHAVIOR: No side effects — pure read. Reads four consecutive bytes starting at `address` and combines them as little-endian (LSB at `address`, MSB at `address+3`). Returns an error if the domain doesn't exist, address+4 exceeds the domain, or the core lacks memory.read_u32_le. " +
      "RETURNS: Single line 'ADDR_HEX: VAL_DEC (0xVAL_HEX)'.",
    inputSchema: {
      type: "object",
      required: ["address"],
      properties: {
        address: { type: "integer", minimum: 0, description: ADDRESS_PARAM_DESC(4) },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_read_range",
    description:
      "PURPOSE: Read a contiguous range of bytes from emulator memory as a hex dump. " +
      "USAGE: Use for >4 bytes (one round-trip vs N frame-latency hops). Max 4096 bytes/call (BizHawk serialization limit); chunk larger reads in 4 KiB. Powers the two-snapshot RAM-hunt workflow (snapshot before/after a known change, diff for matching deltas). " +
      "BEHAVIOR: No side effects — pure read. Returns an error if domain is unknown, length is out of 1-4096, or address+length exceeds the domain. " +
      "RETURNS: 'ADDR_HEX [N bytes, DOMAIN]:' header + space-separated 2-digit uppercase hex bytes.",
    inputSchema: {
      type: "object",
      required: ["address", "length"],
      properties: {
        address: { type: "integer", minimum: 0, description: "Starting byte offset within the chosen memory domain (0-based per-domain, NOT a system-bus address). Reads [address, address+length)." },
        length:  { type: "integer", minimum: 1, maximum: 4096, description: "Number of bytes to read (1-4096; hard cap is BizHawk's per-call serialization limit)." },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },

  // ── Memory writes ───────────────────────────────────────────────────────

  {
    name: "bizhawk_write8",
    description:
      "PURPOSE: Write a single unsigned byte (0-255) to emulator memory at the given address. " +
      "USAGE: Use for single-byte cheats, debug pokes, and game-state mutations (give a player N lives, unlock a flag, set a counter). For 16/32-bit values prefer bizhawk_write16/write32 (single call instead of byte-at-a-time); for spans use bizhawk_write_range. To seed cart save RAM realistically (with proper MBC behavior), prefer bizhawk_load_state with a pre-prepared .State file rather than poking SRAM bytes here. " +
      "BEHAVIOR: DESTRUCTIVE: overwrites whatever was at `address` with no undo (snapshot via bizhawk_save_state first if you need rollback). The write is direct memory access — bypasses MBC bank switches, cartridge mapper side-effects, and DMA semantics — so it cannot be used to emulate cartridge hardware. Returns an error if the domain is unknown, address is out of range, value < 0 or > 255, or the core lacks memory.write_u8. Works whether emulation is paused or running. " +
      "RETURNS: Single line 'Wrote VAL_DEC (0xVAL_HEX) → ADDR_HEX (DOMAIN)'.",
    inputSchema: {
      type: "object",
      required: ["address", "value"],
      properties: {
        address: { type: "integer", minimum: 0, description: ADDRESS_PARAM_DESC(1) },
        value:   { type: "integer", minimum: 0, maximum: 255, description: "Byte value to write. Must be 0-255 (0x00-0xFF). Values outside this range return an error." },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_write16",
    description:
      "PURPOSE: Write an unsigned 16-bit little-endian value to emulator memory at the given address. " +
      "USAGE: Use for 16-bit cheats and pokes (HP, score, coordinates). For single bytes use bizhawk_write8; for 32-bit use bizhawk_write32; for big-endian fields, byteswap and use bizhawk_write_range; for cart save RAM seeding, use bizhawk_load_state. " +
      "BEHAVIOR: DESTRUCTIVE: overwrites two bytes (low byte at `address`, high byte at `address+1`) with no undo. Direct memory write — no MBC/mapper/DMA mediation, see bizhawk_write8 notes. Returns an error if the domain is unknown, address+2 exceeds the domain, value < 0 or > 65535, or the core lacks memory.write_u16_le. " +
      "RETURNS: Single line 'Wrote VAL_DEC (0xVAL_HEX) → ADDR_HEX (DOMAIN)'.",
    inputSchema: {
      type: "object",
      required: ["address", "value"],
      properties: {
        address: { type: "integer", minimum: 0, description: ADDRESS_PARAM_DESC(2) },
        value:   { type: "integer", minimum: 0, maximum: 65535, description: "16-bit value to write. Must be 0-65535 (0x0000-0xFFFF). LSB is written to `address`, MSB to `address+1`. Values outside this range return an error." },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_write32",
    description:
      "PURPOSE: Write an unsigned 32-bit little-endian value to emulator memory at the given address. " +
      "USAGE: Use for 32-bit cheats and pokes (timestamps, large counters, pointers on 32-bit systems). For 8/16-bit values use bizhawk_write8/write16; for big-endian layouts byteswap and use bizhawk_write_range. " +
      "BEHAVIOR: DESTRUCTIVE: overwrites four bytes starting at `address` with no undo (snapshot via bizhawk_save_state first if you need rollback). Direct memory write — bypasses MBC/mapper/DMA, see bizhawk_write8 notes. Returns an error if the domain is unknown, address+4 exceeds the domain, value < 0 or > 4294967295, or the core lacks memory.write_u32_le. " +
      "RETURNS: Single line 'Wrote VAL_DEC (0xVAL_HEX) → ADDR_HEX (DOMAIN)'.",
    inputSchema: {
      type: "object",
      required: ["address", "value"],
      properties: {
        address: { type: "integer", minimum: 0, description: ADDRESS_PARAM_DESC(4) },
        value:   { type: "integer", minimum: 0, maximum: 4294967295, description: "32-bit value to write. Must be 0-4294967295 (0x00000000-0xFFFFFFFF). LSB lands at `address`, MSB at `address+3`. Values outside this range return an error." },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_write_range",
    description:
      "PURPOSE: Write a contiguous byte sequence to emulator memory starting at the given address. " +
      "USAGE: Use whenever you're seeding more than ~4 bytes — one round-trip vs N frame-latency hops compared to looping bizhawk_write8. Maximum 4096 bytes per call (BizHawk serialization limit); for larger writes, batch in 4 KiB chunks. Useful for installing cheat tables, patching code blocks, restoring a captured byte window after experiments, and writing big-endian multi-byte values (byteswap them yourself first). For cart save RAM seeding with proper MBC semantics, use bizhawk_load_state instead. " +
      "BEHAVIOR: DESTRUCTIVE: overwrites N bytes starting at `address` with no undo. Direct memory write — bypasses MBC/mapper/DMA, see bizhawk_write8 notes. Bytes are written sequentially address, address+1, ..., address+N-1. Returns an error if the domain is unknown, address+N exceeds the domain, the array contains a value outside 0-255, or the array length is < 1 or > 4096. " +
      "RETURNS: Single line 'Wrote N bytes → ADDR_HEX (DOMAIN)'.",
    inputSchema: {
      type: "object",
      required: ["address", "bytes"],
      properties: {
        address: { type: "integer", minimum: 0, description: "Starting byte offset within the chosen memory domain. The N bytes [address, address+len) are written." },
        bytes: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 255 },
          minItems: 1,
          maxItems: 4096,
          description: "Byte values to write, one per element (each 0-255). Length 1-4096 (hard caps from BizHawk's serialization limit). Written sequentially from `address`.",
        },
        domain:  { type: "string", description: DOMAIN_PARAM_DESC },
      },
      additionalProperties: false,
    },
  },

  // ── Memory search ─────────────────────────────────────────────────────────

  {
    name: "bizhawk_search_memory",
    description:
      "PURPOSE: Find every address in a memory domain whose value equals a target — a Cheat-Engine-style value scan with iterative narrowing. " +
      "USAGE: Two modes. FIRST scan — omit `addresses`: sweeps the whole domain (or the [start, start+length) window you give) and returns matching offsets. NEXT scan — pass `addresses` (the offsets a prior scan returned): keeps only those that STILL equal `value`, the classic 'the value changed to X — which of my candidates match now?' narrowing. Typical RAM hunt: search a known value (lives=3) → play until it changes → search the new value passing the prior addresses → repeat until a handful remain, then poke them with bizhawk_write*. Pick `width` to match the field size; leave `aligned` true (steps by the width — fast and standard) unless you suspect an unaligned value. " +
      "BEHAVIOR: No side effects — pure read. A FIRST scan runs synchronously inside one bridge tick and briefly stalls the emulator: it bulk-reads the window in one engine call where the build supports it (cap 16 MiB per scan) and falls back to a byte-by-byte read otherwise (cap 256 KiB per scan — chunk larger windows with start+length). Results are capped at `max_results` (default 200); when more matched, `count` reports the true total and the result is flagged truncated — narrow with a more specific value or range. A NEXT scan is exact over whatever addresses you pass. Returns an error on unknown domain, a value out of range for the width, or a scan window over the cap. " +
      "RETURNS: A summary line (match count, value, width, bytes scanned) followed by the matching offsets as per-domain hex (0-based — the same offsets the read/write tools take).",
    inputSchema: {
      type: "object",
      required: ["value"],
      properties: {
        value: { type: "integer", minimum: 0, maximum: 4294967295, description: "Target value to find. Must fit the chosen width (0-255 for u8, 0-65535 for u16, 0-4294967295 for u32)." },
        width: { type: "string", enum: ["u8", "u16", "u32"], default: "u16", description: "Value width. u16/u32 are little-endian (BizHawk default). Match the field's real size — a u8 search won't find a 16-bit counter." },
        addresses: {
          type: "array",
          items: { type: "integer", minimum: 0 },
          description: "NEXT-scan candidate offsets (from a prior scan's output). When present, only these are re-read and filtered; `start`/`length`/`aligned` are ignored.",
        },
        start: { type: "integer", minimum: 0, default: 0, description: "FIRST-scan window start (0-based domain offset). Default 0." },
        length: { type: "integer", minimum: 1, description: "FIRST-scan window length in bytes. Omit to scan to the end of the domain (needs memory.getmemorydomainsize on the build)." },
        aligned: { type: "boolean", default: true, description: "FIRST-scan stride: true steps by the width (aligned — fast, standard for game values); false steps by 1 byte (catches unaligned values, slower)." },
        domain: { type: "string", description: DOMAIN_PARAM_DESC },
        max_results: { type: "integer", minimum: 1, maximum: 5000, default: 200, description: "Max offsets to return (1-5000, default 200). `count` always reports the true match total even when the returned list is truncated." },
      },
      additionalProperties: false,
    },
  },

  // ── Input ───────────────────────────────────────────────────────────────

  {
    name: "bizhawk_press_buttons",
    description:
      "PURPOSE: Set the joypad button state for one player for EXACTLY the next emulated frame. " +
      "USAGE: Drive games with input. Each call sets joypad state for ONE frame only — the very next frame BizHawk processes. After that frame, BizHawk's input goes back to whatever the human user is holding (typically nothing). " +
      "To HOLD a button across N consecutive frames, INTERLEAVE: call bizhawk_press_buttons + bizhawk_frame_advance(count=1) N times in a loop. " +
      "DO NOT call bizhawk_press_buttons once and then bizhawk_frame_advance(count=N) — only the first of those N frames sees the button; the rest are no-input. Verified empirically against SNES Super Metroid in May 2026: a 60-frame advance after a single press_buttons(Right) moved Samus the same +1 pixel as a 10-frame advance, because frames 2-60 had no input. " +
      "To release a button mid-hold, just stop calling press_buttons for it; the next frame_advance will see it released. " +
      "BEHAVIOR: Modifies emulator input state for the next frame poll only — no other side effects. Returns an error if the loaded core doesn't expose joypad.set. Button names that aren't valid for the active core are silently ignored by BizHawk (no error). " +
      "RETURNS: Single line 'Set joypad N: BUTTON+BUTTON+...' or '... (all released)' if nothing was pressed. " +
      `\n\nButton names vary per system. Common names across cores: ${VALID_BUTTONS.join(", ")}. Use whatever names the active core understands — if unsure, try a name and check BizHawk's input display, or use bizhawk_get_info to confirm joypad_set is available.`,
    inputSchema: {
      type: "object",
      required: ["buttons"],
      properties: {
        buttons: {
          type: "object",
          description: "Map of button name (string, case-sensitive per the active core) → pressed (boolean: true=pressed, false=released). Example: {\"A\": true, \"Up\": true} presses A and Up while leaving everything else released. Names not recognized by the active core are silently ignored.",
          additionalProperties: { type: "boolean" },
        },
        player: {
          type: "integer",
          minimum: 1,
          default: 1,
          description: "Player number (1-based). Default 1. For multi-controller cores (e.g. N64 with 4 controllers) pass 2/3/4 to address other players.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_press_buttons_multi",
    description:
      "PURPOSE: Set joypad input for MULTIPLE controllers at once, all applied to the SAME next emulated frame. " +
      "USAGE: Use for 2+ player games where controllers must act on the same frame — fighting, racing, co-op (e.g. P1 presses A while P2 presses Right on the very same frame). This is the ONLY way to get simultaneous multi-controller input: calling bizhawk_press_buttons twice in a row lands the two presses on DIFFERENT frames, because each bridge command is followed by exactly one frame advance. For a single controller use bizhawk_press_buttons; for long scripted single-controller runs use bizhawk_play_input_sequence. " +
      "Like bizhawk_press_buttons this is ONE-FRAME input — to HOLD across N frames, interleave bizhawk_press_buttons_multi + bizhawk_frame_advance(count=1) N times (do NOT call it once then frame_advance(count=N); only the first frame would see the input). " +
      "BEHAVIOR: Calls joypad.set once per listed controller before the next frame advance, so they all take effect together. For each listed player, anything not in its `buttons` map is released; players you omit entirely are left to whatever the human is holding (usually nothing). Returns an error if the loaded core doesn't expose joypad.set. Button names not valid for the active core are silently ignored by BizHawk. " +
      "RETURNS: Single line e.g. 'Set 2 controller(s) for next frame — P1: A+Right; P2: B'. " +
      `\n\nButton names vary per system. Common names across cores: ${VALID_BUTTONS.join(", ")}.`,
    inputSchema: {
      type: "object",
      required: ["players"],
      properties: {
        players: {
          type: "array",
          minItems: 1,
          description: "One entry per controller to drive this frame. Each entry sets that player's full input for the upcoming frame; list every controller that must act simultaneously.",
          items: {
            type: "object",
            required: ["player", "buttons"],
            additionalProperties: false,
            properties: {
              player: { type: "integer", minimum: 1, description: "Player number (1-based): 1, 2, 3, 4 … Maps to the controller port on multi-controller cores (SNES multitap, N64, Genesis)." },
              buttons: {
                type: "object",
                additionalProperties: { type: "boolean" },
                description: "Map of button name → pressed (boolean). Same semantics as bizhawk_press_buttons.buttons. Empty object = no input for this player on this frame.",
              },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_play_input_sequence",
    description:
      "PURPOSE: Play a pre-built sequence of per-frame joypad inputs back-to-back, advancing one frame per element, ENTIRELY SERVER-SIDE in a single bridge round-trip. Optionally captures screenshots AND labeled memory reads at fixed frame intervals during the play, and optionally aborts play early when a specified memory address changes. All observations come back inline so the agent sees the full trajectory + game state in one tool response. " +
      "USAGE: Use whenever you have ≥10 frames of inputs to play in order — TAS movie playback, scripted multi-frame sequences, AI-search of input patterns, agent-driven gameplay. ONE bridge round-trip ships N frames instead of the 2N round-trips you'd pay looping bizhawk_press_buttons + bizhawk_frame_advance(1). For sequences over ~200 frames, CHUNK. " +
      "FOR AGENT-DRIVEN PLAY: combine `screenshot_every`, `observe_memory`, and `stop_on_memory_change` for the killer pattern — 'walk right for up to 200 frames, observing screenshot+x+y+hp every second, but STOP the moment the room ID changes'. The agent sees: where Samus was at each second, AND whether the goal (room transition) was reached, AND screenshots for visual confirmation — all in one tool response. " +
      "BEHAVIOR: For each `frames` element, calls joypad.set with that frame's buttons then emu.frameadvance. The bridge's main poll loop is BLOCKED for the duration of the call (no other RPCs, no heartbeat) until the sequence finishes or fails. With `screenshot_every`, each captured screenshot adds ~1 frame of wall-clock. With `observe_memory`, each observation also reads the listed memory addresses at the same frame the screenshot was taken — values come back labeled by `name` in each observation's `memory` field. With `stop_on_memory_change`, the bridge records the listed address's value before the first frame, re-reads it after each frame, and aborts the sequence the moment it changes (a final observation is captured at the stop frame regardless of cadence). Returns an error if joypad.set / emu.frameadvance / client.screenshot is missing when needed, if any `observe_memory` entry references an unknown domain, if any `width` isn't 'u8' / 'u16' / 'u32', or if any address is out of range. " +
      "RETURNS: A text summary ('Played N frames. Final framecount: M. Stopped early: yes/no [reason]. Captured K observations with their memory values') followed by K inline image content blocks (one per observation, in frame order). Each observation in the text summary includes its frame_offset and labeled memory values so the agent can correlate the visible screenshot with the game state at that exact frame.",
    inputSchema: {
      type: "object",
      required: ["frames"],
      properties: {
        frames: {
          type: "array",
          description:
            "Array of per-frame input objects. Each element describes ONE emulated frame: " +
            "`{\"buttons\": {\"Right\": true, ...}, \"player\": 1}`. Empty `buttons` (or empty object) = no input on that frame. " +
            "`player` defaults to 1 if omitted. Array order = frame playback order. " +
            "Chunk longer sequences across multiple calls (≤200 frames each is a reasonable upper bound) to keep the bridge responsive.",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              buttons: {
                type: "object",
                description: "Map of button name → pressed (boolean). Same semantics as bizhawk_press_buttons.buttons. Omit or empty = no input on this frame.",
                additionalProperties: { type: "boolean" },
              },
              player: {
                type: "integer",
                minimum: 1,
                default: 1,
                description: "Player number (1-based). Default 1.",
              },
            },
          },
        },
        screenshot_every: {
          type: "integer",
          minimum: 1,
          description:
            "Optional. If set, capture a PNG screenshot every N frames during playback (and one extra at the final frame regardless of remainder). Each screenshot costs ~1 wall-clock frame for client.screenshot, so 60 (≈1 sec of game time) is a good default — captures meaningful state changes without doubling batch latency. Omit to skip screenshots. If `observe_memory` is also set, screenshots and memory reads happen at the same observation points.",
        },
        screenshot_dir: {
          type: "string",
          description:
            "Optional. Directory to write screenshot PNGs into when `screenshot_every` is set. Default: C:/temp. Must exist and be writable. Files are named `<prefix>-NNNN.png` where NNNN is the frame offset within the batch (zero-padded to 4 digits).",
        },
        screenshot_prefix: {
          type: "string",
          description:
            "Optional. Filename prefix for screenshots when `screenshot_every` is set. Default: 'obs'.",
        },
        observe_memory: {
          type: "array",
          description:
            "Optional. List of memory reads to perform at each observation point (alongside screenshots if `screenshot_every` is also set). Each result lands in the observation's `memory` field keyed by `name`. " +
            "Use this to track game-state values per observation — e.g. on Super Metroid, track HP/X/Y/room-ID at each screenshot so you see how state changes across the play batch.",
          items: {
            type: "object",
            required: ["name", "address", "width"],
            additionalProperties: false,
            properties: {
              name: {
                type: "string",
                description: "Label for this reading in the output observation. Choose something semantic (e.g. 'hp', 'samus_x', 'room').",
              },
              domain: {
                type: "string",
                description: "Optional case-sensitive memory domain. Omit to use BizHawk's currently selected domain. Same semantics as the standalone read tools.",
              },
              address: {
                type: "integer",
                minimum: 0,
                description: "Byte offset within the chosen memory domain (0-based per-domain).",
              },
              width: {
                type: "string",
                enum: ["u8", "u16", "u32"],
                description: "Read width. 'u16'/'u32' are little-endian (BizHawk's default). For big-endian reads, use width 'u8' multiple times and reassemble client-side (rare).",
              },
            },
          },
        },
        stop_on_memory_change: {
          type: "object",
          description:
            "Optional. If set, the bridge reads the specified memory value before the first frame, re-reads it after every frame, and ABORTS the play sequence the moment it changes. The result will have `stopped_early: true` and `stop_reason: 'memory_changed'`. A final observation is captured at the stop frame even if it's not on the normal cadence. " +
            "Killer use case: watch the room ID — Samus walks through a door, room ID changes, play stops at the exact frame of the transition.",
          required: ["address", "width"],
          additionalProperties: false,
          properties: {
            domain: {
              type: "string",
              description: "Optional case-sensitive memory domain. Same semantics as observe_memory[].domain.",
            },
            address: {
              type: "integer",
              minimum: 0,
              description: "Byte offset within the chosen memory domain to monitor.",
            },
            width: {
              type: "string",
              enum: ["u8", "u16", "u32"],
              description: "Read width for the monitored value. Must match the underlying field's actual width (a u8 watch on a u16 field will only trigger on low-byte changes).",
            },
          },
        },
      },
      additionalProperties: false,
    },
  },

  // ── Emulator control ───────────────────────────────────────────────────

  {
    name: "bizhawk_pause",
    description:
      "PURPOSE: Pause emulation — freeze game-logic clocks and hold the current frame on screen. " +
      "USAGE: Use before a sequence of memory-inspect / write / screenshot calls when you need a stable game state across calls (so the game doesn't advance between your reads). Use bizhawk_unpause to resume; use bizhawk_frame_advance to step single frames without leaving pause. " +
      "BEHAVIOR: Modifies emulator run state. The Lua bridge keeps polling the socket while paused, so all other tool calls (memory r/w, screenshot, save_state, etc.) still work. Returns an error if the loaded core doesn't expose emu.pause — check `capabilities.pause` in bizhawk_get_info first to handle that case gracefully. Calling pause when already paused is a no-op. " +
      "RETURNS: Single line 'Emulation paused'.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_unpause",
    description:
      "PURPOSE: Resume emulation after a pause, returning to normal real-time playback. " +
      "USAGE: Counterpart to bizhawk_pause. Use after a paused inspection sequence is complete. To advance only a few frames without resuming full speed, use bizhawk_frame_advance instead. " +
      "BEHAVIOR: Modifies emulator run state. Returns an error if the loaded core doesn't expose emu.unpause — check `capabilities.unpause` in bizhawk_get_info first. Calling unpause when not paused is a no-op. " +
      "RETURNS: Single line 'Emulation resumed'.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_frame_advance",
    description:
      "PURPOSE: Step emulation by exactly N frames (default 1) and return the new framecount. " +
      "USAGE: Use for frame-precise input automation (combine with bizhawk_press_buttons), animation inspection, or letting the system initialize after a hard reset (RAM is mostly zero in the first ~30 frames after bizhawk_reset). For long jumps (thousands of frames) prefer bizhawk_save_state / bizhawk_load_state of a pre-prepared state — frame_advance scales linearly. Works whether emulation is currently paused or running and does NOT change the pause state. " +
      "BEHAVIOR: Advances the game-logic clock by N frames. Each step costs roughly one real frame (~16ms at 60Hz) plus one bridge round-trip — so advancing 600 frames takes ~10 seconds wall-clock. Returns an error if the loaded core doesn't expose emu.frameadvance. " +
      "RETURNS: Single line 'Advanced N frame(s). Framecount: NEW_COUNT'.",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1, default: 1, description: "Number of frames to advance (≥1, default 1). Latency scales linearly: ~16ms per frame at 60Hz. New framecount = previous framecount + count." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_reset",
    description:
      "PURPOSE: Reset the loaded core — equivalent to a hard reset (power cycle) of the emulated console. " +
      "USAGE: Use to start fresh from boot. To return to a specific known-good point instead of boot, use bizhawk_load_state with a previously saved state file. " +
      "BEHAVIOR: DESTRUCTIVE: RAM contents become indeterminate (typically zeroed), CPU returns to the reset vector, framecount resets to 0, joypad state clears, and any in-progress audio/video state is discarded. The loaded ROM stays loaded — only volatile state is cleared. Unsaved game progress is lost. Returns an error if the loaded core doesn't expose client.reboot_core — check `capabilities.reboot_core` in bizhawk_get_info first. " +
      "RETURNS: Single line 'Core reset'.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_screenshot",
    description:
      "PURPOSE: Capture a PNG screenshot of the current emulator display, save it to disk, and return it inline as an MCP image block. " +
      "USAGE: Use to inspect visible game state. If `path` is omitted, saves to a temporary file under the OS temp directory. Images larger than 1572864 bytes are omitted inline and only the path and reason are returned. " +
      "BEHAVIOR: Overwrites the file at `path` if it exists. Returns an error if the parent directory doesn't exist, the path isn't writable, or the core doesn't expose client.screenshot. " +
      "RETURNS: Text with the saved path (plus an inline image block when the file is readable and within the size cap).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional filesystem path to write the PNG to. Defaults to a unique file under the OS temp directory. Overwritten without prompt if present." },
      },
      additionalProperties: false,
    },
  },

  // ── Layouts & structured observation ───────────────────────────────────

  {
    name: "bizhawk_list_layouts",
    description:
      "PURPOSE: List available memory layout files and their group names from the layouts directory (without returning raw addresses). " +
      "USAGE: Call before bizhawk_observe to discover which game layouts and groups exist. Invalid JSON or schema files are reported in `errors` without preventing valid layouts from loading. " +
      "BEHAVIOR: Pure local read of the layouts directory (BIZHAWK_LAYOUTS or package `layouts/`). Does not talk to BizHawk. " +
      "RETURNS: JSON object `{ layouts: [{ name, system, groups }], errors: [{ file, message }] }`.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_observe",
    description:
      "PURPOSE: Read all fields in one named group of a memory layout in a single bridge round-trip, optionally attaching one native-resolution screenshot. " +
      "USAGE: Prefer this over calling bizhawk_read8/16/32 repeatedly when a layout exists for the game. Addresses are resolved from the layout file on disk and are not echoed back in the response. " +
      "BEHAVIOR: Pure read of emulator memory (plus a temporary PNG file when `screenshot: true`). Validates layout/group locally and checks `system` against `emu.getsystemid()` before reading. If the screenshot fails or exceeds 1572864 bytes, field values are still returned and the image is omitted with a reason. " +
      "RETURNS: JSON text `{ fields: { [name]: number }, ... }` plus an optional MCP image block.",
    inputSchema: {
      type: "object",
      required: ["layout", "group"],
      properties: {
        layout: { type: "string", description: "Layout name (as returned by bizhawk_list_layouts)." },
        group: { type: "string", description: "Group name within the layout (as returned by bizhawk_list_layouts)." },
        screenshot: { type: "boolean", default: false, description: "When true, capture a screenshot during the same bridge call and attach it inline as one image block." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_write_layout",
    description:
      "PURPOSE: Write one or more named fields in a memory layout group in a single bridge round-trip. " +
      "USAGE: Prefer this over calling bizhawk_write8/16/32 when a layout exists (e.g. setting `rupees`, `hp`, or `hookshot` in `alttpr`). " +
      "BEHAVIOR: DESTRUCTIVE TO LIVE MEMORY: overwrites the resolved addresses. Validates layout, group, field names, width integer range, and `system` against `emu.getsystemid()` before writing anything. " +
      "RETURNS: JSON object `{ written: { [name]: number } }` (addresses are not echoed).",
    inputSchema: {
      type: "object",
      required: ["layout", "group", "values"],
      properties: {
        layout: { type: "string", description: "Layout name (as returned by bizhawk_list_layouts)." },
        group: { type: "string", description: "Group name within the layout." },
        values: {
          type: "object",
          additionalProperties: { type: "integer", minimum: 0 },
          description: "Map of field name to non-negative integer value (must fit the field's width).",
        },
      },
      additionalProperties: false,
    },
  },

  // ── Save state ─────────────────────────────────────────────────────────

  {
    name: "bizhawk_save_state",
    description:
      "PURPOSE: Save the entire emulator state (RAM, CPU/PPU/APU registers, mapper state, sound chip state, timing) to a file at the given path. " +
      "USAGE: Use as a rollback point before risky writes, to bookmark interesting game states, or to share repro states. The companion bizhawk_load_state can perfectly restore from this file. BizHawk's savestate API is path-based (NOT slot-based like mGBA's). " +
      "BEHAVIOR: DESTRUCTIVE TO TARGET FILE: overwrites the file at `path` if it exists, with no prompt or backup. The state file is bound to the EXACT ROM and BizHawk core version that produced it — loading it on a different ROM or core version usually crashes the core. Returns an error if the parent directory doesn't exist, the path isn't writable, or the core doesn't expose savestate.save. " +
      "RETURNS: Single line 'Saved state to PATH'.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute filesystem path to write the .State file to (extension is convention, not required). Parent directory must exist. File is overwritten without prompt if present." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_load_state",
    description:
      "PURPOSE: Restore the emulator from a previously saved .State file at the given path. " +
      "USAGE: Counterpart to bizhawk_save_state. Use to undo a sequence of writes/inputs (the snapshot/experiment/restore workflow), to jump to a bookmarked game state, or to start each tool-call sequence from a known baseline. To start fresh from console boot instead, use bizhawk_reset. " +
      "BEHAVIOR: DESTRUCTIVE TO LIVE STATE: replaces ALL current emulator state (RAM, registers, mapper, audio, framecount) with the file's contents. Anything not previously snapshotted is lost. The state file MUST come from the same ROM and same BizHawk core version that produced it — loading an incompatible state typically crashes the core. Returns an error if the file doesn't exist, isn't a valid BizHawk state, or the core doesn't expose savestate.load. " +
      "RETURNS: Single line 'Loaded state from PATH'.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute filesystem path to an existing .State file produced by bizhawk_save_state on this same ROM and BizHawk core version. Loading mismatched files typically crashes the core." },
      },
      additionalProperties: false,
    },
  },

  // ── Debug: registers, disassembly, breakpoints ────────────────────────

  {
    name: "bizhawk_get_registers",
    description:
      "PURPOSE: Read the CPU registers and flags of the loaded core (plus total executed cycles when exposed). " +
      "USAGE: Pass `names` to fetch only a small subset of registers and save tokens, or omit `names` to inspect the full map once and discover exact register names for the loaded core (e.g. `A`, `X`, `Y`, `PC`, `S`, `P` on NES/SNES). " +
      "BEHAVIOR: Pure read. Returns an error listing available register names if any requested name is unknown, or if the core does not expose `emu.getregisters`. " +
      "RETURNS: JSON object `{ registers: { [name]: number }, cycles?: number }`.",
    inputSchema: {
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of exact register names to return.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_set_register",
    description:
      "PURPOSE: Write an integer value to a named CPU register or flag. " +
      "USAGE: Use to test branches, force a return value, or tweak flags while paused. Discover valid names with `bizhawk_get_registers`. " +
      "BEHAVIOR: DESTRUCTIVE TO LIVE CPU STATE: mutates the live register immediately. Returns an error listing available names if unknown, or if the core does not expose `emu.setregister`. " +
      "RETURNS: JSON object `{ name, value }` (read back from the core when `emu.getregister` is available).",
    inputSchema: {
      type: "object",
      required: ["name", "value"],
      properties: {
        name: { type: "string", description: "Exact CPU register or flag name (case-sensitive)." },
        value: { type: "integer", description: "Integer value to assign to the register." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_disassemble",
    description:
      "PURPOSE: Disassemble `count` consecutive instructions starting at `address` (or a loaded `symbol`) using the loaded core's disassembler (`emu.disassemble`). " +
      "USAGE: Pass the current `PC`, a bus address, or a `.sym` label name to inspect code around a breakpoint hit. Defaults to 16 instructions (capped at 64). " +
      "BEHAVIOR: Pure read. Uses the core's default domain (System Bus) when `domain` is omitted. When a `.sym` file is loaded, annotates matching addresses with `symbol` (and the first instruction with `Label+0xN` if within 0x100 bytes). Returns an error if the active core does not support disassembly or returns nil for the first instruction. " +
      "RETURNS: JSON object `{ instructions: [{ address, disasm, length, symbol? }] }`.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "integer", minimum: 0, description: "Starting address (PC / bus address). Required unless `symbol` is given." },
        symbol: { type: "string", description: "Optional symbol name from the loaded .sym file (alternative to `address`)." },
        count: { type: "integer", minimum: 1, maximum: 64, default: 16, description: "Number of instructions to disassemble (1..64, default 16)." },
        domain: { type: "string", description: "Optional memory domain name. Omit to use the core's default (System Bus)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_set_breakpoint",
    description:
      "PURPOSE: Add or remove a bus-level execution, read, or write breakpoint (watchpoint) via BizHawk Lua callbacks (`event.on_bus_exec/read/write`). " +
      "USAGE: Set `action: 'add'` with `type` and `address` (or a loaded `symbol`) to register a breakpoint, optionally filtered by `value` / `mask` / `op` inside Lua before snapshotting. Or set `action: 'remove'` with `id` (or `all: true`). " +
      "BEHAVIOR: Callbacks capture exact `addr`, `val`, `frame`, `cycle`, and optional `registers`/`disasm` at the exact hit instant into a bounded 200-entry ring buffer. When `pause_on_hit` is true (default), emulation pauses at the END of the current frame (BizHawk Lua cannot halt mid-instruction). If a core passes `val == nil`, a value filter does not match. Use `bizhawk_get_breakpoint_hits` to read captured snapshots. " +
      "RETURNS: JSON describing the added breakpoint (including its `id`) or `{ removed: string[], remaining: number }`.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["add", "remove"], description: "'add' to register a new breakpoint, 'remove' to unregister." },
        type: { type: "string", enum: ["exec", "read", "write"], description: "Required for action='add'. Trigger kind." },
        address: { type: "integer", minimum: 0, description: "Bus address to watch (required for action='add' unless `symbol` is given)." },
        symbol: { type: "string", description: "Optional symbol name from the loaded .sym file (alternative to `address` for action='add')." },
        name: { type: "string", description: "Optional human-readable label for the breakpoint." },
        scope: { type: "string", description: "Optional callback scope (discover with bizhawk_list_breakpoints)." },
        pause_on_hit: { type: "boolean", default: true, description: "For action='add'. Pause emulation at end of frame when hit (default true)." },
        capture_registers: { type: "boolean", default: true, description: "For action='add'. Snapshot CPU registers at the hit instant (default true)." },
        capture_disasm: { type: "boolean", default: false, description: "For action='add'. Snapshot disassembled instruction at the hit address (default false)." },
        once: { type: "boolean", default: false, description: "For action='add'. Auto-remove breakpoint after its first hit (default false)." },
        value: { type: "integer", description: "For action='add'. Optional filter value; only hits where `val` satisfies `op` against `value` are recorded/paused." },
        mask: { type: "integer", description: "For action='add'. Optional bitwise mask applied to both `val` and `value` before comparing (requires `value`)." },
        op: { type: "string", enum: ["eq", "ne", "lt", "le", "gt", "ge"], default: "eq", description: "For action='add'. Comparison operator for `value` filter (default 'eq'; requires `value`)." },
        id: { type: "string", description: "For action='remove'. Breakpoint id returned by action='add'." },
        all: { type: "boolean", default: false, description: "For action='remove'. When true, removes every active breakpoint." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_list_breakpoints",
    description:
      "PURPOSE: List all active breakpoints registered by this bridge and the available callback scopes (`event.availableScopes`) for the loaded core. " +
      "USAGE: Call to check active breakpoint IDs before removing them, or to discover valid `scope` names for `bizhawk_set_breakpoint`. " +
      "BEHAVIOR: Pure read. " +
      "RETURNS: JSON object `{ breakpoints: [...], scopes: string[] }`.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_get_breakpoint_hits",
    description:
      "PURPOSE: Read recorded breakpoint hit snapshots from the Lua ring buffer (capped at 200 entries; oldest dropped on overflow). " +
      "USAGE: Call after advancing frames or unpausing to inspect hits. `clear` defaults to true so returned hits are drained and won't be re-sent on the next call. " +
      "BEHAVIOR: Drains up to `limit` hits and resets `dropped` when `clear` is true; pure read when `clear` is false. " +
      "RETURNS: JSON object `{ hits: [{ id, name, type, addr, val, flags, frame, cycle, registers?, disasm? }], dropped, remaining }`.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50, description: "Maximum number of hits to return (1..200, default 50)." },
        clear: { type: "boolean", default: true, description: "When true (default), remove returned hits from the buffer and reset dropped count." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_memory_snapshot",
    description:
      "PURPOSE: Save, diff, list, or delete named in-memory RAM snapshots inside the Lua bridge to hunt changed bytes without dumping whole domains into context. " +
      "USAGE: Call `action: 'save'` (e.g. on `WRAM`), advance frames or trigger an event, then call `action: 'diff'` with the snapshot `name` to return only changed/increased/decreased/unchanged bytes. Up to 16 snapshots can be stored at once; saving an existing name overwrites it. " +
      "BEHAVIOR: Pure read of emulated memory (stores byte copies inside Lua memory; cleared when the script exits). Bulk reads are capped at 16 MB (256 KB on builds without bulk readers). " +
      "RETURNS: JSON object matching the action (`save`, `diff`, `list`, or `delete`).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["save", "diff", "list", "delete"], description: "Operation to perform." },
        name: { type: "string", description: "Snapshot name (optional for 'save', required for 'diff', required for 'delete' unless all=true)." },
        domain: { type: "string", description: "For 'save'. Memory domain (defaults to current domain)." },
        start: { type: "integer", minimum: 0, description: "For 'save' (default 0) or 'diff' (sub-range start within snapshot)." },
        length: { type: "integer", minimum: 1, description: "For 'save' (default to end of domain) or 'diff' (sub-range length within snapshot)." },
        mode: { type: "string", enum: ["changed", "increased", "decreased", "unchanged"], default: "changed", description: "For 'diff'. Comparison mode (default 'changed')." },
        max_results: { type: "integer", minimum: 1, maximum: 1000, default: 100, description: "For 'diff'. Max changed bytes returned (1..1000, default 100)." },
        all: { type: "boolean", default: false, description: "For 'delete'. When true, deletes all snapshots." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_symbols",
    description:
      "PURPOSE: Load, clear, inspect, or search a WLA-DX / Asar / RGBDS `.sym` symbol file (`[labels]` with `BB:AAAA Name` or `AAAAAA Name`) in the Node MCP server. " +
      "USAGE: Load a `.sym` file (or set `BIZHAWK_SYMBOLS` env var) so `bizhawk_disassemble` and `bizhawk_get_breakpoint_hits` automatically annotate addresses with labels, and `bizhawk_disassemble` / `bizhawk_set_breakpoint` accept `symbol` names. Use `action: 'lookup'` to search labels without dumping the whole file into context. " +
      "BEHAVIOR: Pure Node-side operation; does not talk to BizHawk. " +
      "RETURNS: JSON object (`{ path, count }`, `{ cleared: true }`, or `{ matches: [{ name, address, offset? }] }`).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["load", "clear", "status", "lookup"], description: "Operation to perform." },
        path: { type: "string", description: "For 'load'. Path to the symbol file." },
        format: { type: "string", enum: [...SYMBOL_FORMATS], default: "auto", description: "For 'load'. Symbol file format (default 'auto')." },
        query: { type: "string", description: "For 'lookup'. Case-insensitive label name substring (exact matches first)." },
        address: { type: "integer", minimum: 0, description: "For 'lookup'. Bus address to resolve (exact or nearest prior label within 0x100 bytes)." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "For 'lookup'. Max matches returned (1..100, default 20)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_mem_state",
    description:
      "Manage fast in-memory BizHawk savestates (save, load, list, delete) for rapid rollback and branching without touching disk. Up to 16 named states are retained in RAM; saving an existing name overwrites it. States are cleared on ROM load or Lua script reload.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["save", "load", "list", "delete"], description: "Operation to perform." },
        name: { type: "string", description: "State name. Optional for 'save' (defaults to 'state-N'); required for 'load' and single 'delete'." },
        all: { type: "boolean", description: "For 'delete'. Set true to delete all in-memory states." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_layers",
    description:
      "Get or toggle PPU/graphics layers on SNES (bg1-bg4, obj1-obj4; requires the BSNES core in BizHawk 2.11 as BSNESv115+ and Snes9x ignore setlayer) or NES (background, sprites) for visual debugging. Other systems return an error listing supported systems.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "set"], description: "'get' returns all layer states; 'set' toggles specified layers." },
        layers: {
          type: "object",
          additionalProperties: { type: "boolean" },
          description: "For 'set'. Map of layer name to boolean visibility (e.g. { bg1: false, obj1: true }).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_load_rom",
    description:
      "Load a ROM file into the running BizHawk instance. Clears active breakpoints, memory snapshots, and in-memory savestates from the previous ROM, preserves paused state, and returns the new system ID, ROM name, framecount, and paused flag.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute path to the ROM file to open." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_scan_pattern",
    description:
      "Scan a memory domain for an IDA/Cheat-Engine-style byte pattern (AOB) with full-byte ('??'/'?') and nibble ('?F'/'A?') wildcards (1..256 bytes, not all-wildcard). Complements scalar bizhawk_search_memory. Annotates matches with loaded WLA-DX symbols when present.",
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Hex byte pattern with optional wildcards (e.g. 'A9 00 8D ?? ?F' or 'A9008D????')." },
        domain: { type: "string", description: "Memory domain to scan (defaults to active domain)." },
        start: { type: "integer", minimum: 0, default: 0, description: "0-based start offset in the domain (default 0)." },
        length: { type: "integer", minimum: 1, description: "Number of bytes to scan (defaults to remainder of domain)." },
        max_results: { type: "integer", minimum: 1, maximum: 5000, default: 200, description: "Max matching addresses to return (1..5000, default 200)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_wait_for",
    description:
      "Step frames up to max_frames (optionally holding controller buttons) until a raw memory address or layout field satisfies a condition (eq, ne, gt, lt, gte, lte, changed, bit_set, bit_clear) or a pause_on_hit breakpoint pauses execution. Preserves paused state when done.",
    inputSchema: {
      type: "object",
      required: ["op", "max_frames"],
      properties: {
        address: { type: "integer", minimum: 0, description: "Raw 0-based memory address (mutually exclusive with layout/group/field)." },
        domain: { type: "string", description: "Memory domain for raw address (defaults to active domain)." },
        width: { type: "string", enum: [...WAIT_WIDTHS], default: "u8", description: "Read width for raw address (default u8)." },
        layout: { type: "string", description: "Layout name (requires group and field; mutually exclusive with address)." },
        group: { type: "string", description: "Group name inside the layout." },
        field: { type: "string", description: "Field name inside the group." },
        op: { type: "string", enum: [...WAIT_OPS], description: "Condition operator to evaluate." },
        value: { type: "integer", minimum: 0, maximum: 4294967295, description: "Comparison target (required except for 'changed', or 'bit_set'/'bit_clear' when mask is set)." },
        mask: { type: "integer", minimum: 0, maximum: 4294967295, description: "Optional bitmask applied before comparison (or mask for bit_set/bit_clear)." },
        max_frames: { type: "integer", minimum: 1, maximum: 36000, description: "Maximum frames to advance (1..36000)." },
        poll_interval: { type: "integer", minimum: 1, maximum: 60, default: 1, description: "Evaluate condition every N frames (1..60, default 1)." },
        hold_buttons: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "object", additionalProperties: { type: "boolean" } },
          ],
          description: "Optional buttons to hold each frame (array of button names or { button: boolean } map).",
        },
        player: { type: "integer", minimum: 1, description: "Optional player/controller index (>= 1) for hold_buttons." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_launch",
    description:
      "Start, stop, restart, or check status of a managed EmuHawk (BizHawk) subprocess pointed at this MCP server's TCP listener and lua/bridge.lua. Supports optional per-system core overrides (generates a full temporary BizHawk config so EmuHawk does not hang on partial JSON), an optional .bk2 movie via --movie=, and an executable override.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "stop", "restart", "status"], description: "Lifecycle operation to perform." },
        rom: { type: "string", description: "Path to the ROM file to launch. Required for 'start' and 'restart'." },
        cores: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional map of system ID to preferred core name (e.g. { SNES: 'BSNES' }).",
        },
        movie: { type: "string", description: "Optional path to a .bk2 movie file passed via --movie=." },
        exe: { type: "string", description: "Optional override path to EmuHawk.exe." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_movie",
    description:
      "Inspect and control BizHawk TAS movies (.bk2): status, play, stop, save, set_readonly, and get_input. Note: BizHawk 2.11 Lua has no movie.record(); start recording via CLI (--movie= in bizhawk_launch), the BizHawk UI, or set_readonly(false) on a loaded movie.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["status", "play", "stop", "save", "set_readonly", "get_input"],
          description: "Movie operation to perform.",
        },
        path: { type: "string", description: "For 'play'. Path to the .bk2 movie file (checked locally before calling BizHawk)." },
        save_changes: { type: "boolean", description: "For 'stop'. Whether to save changes before closing the movie." },
        filename: { type: "string", description: "For 'save'. Optional output filename; omit to save in place." },
        read_only: { type: "boolean", description: "For 'set_readonly'. Required boolean (true = playback/read-only, false = read+write)." },
        frame: { type: "integer", minimum: 0, description: "For 'get_input'. Required 0-based frame index." },
        controller: { type: "integer", minimum: 1, description: "For 'get_input'. Optional 1-based controller index." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_speed",
    description:
      "Get or set BizHawk emulation speed and frameskip. 'get' returns turbo status and approximate framerate; 'set' applies speed percent (1..6400) and/or frameskip (0..60) — at least one is required.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "set"], description: "'get' queries speed status; 'set' updates percent and/or frameskip." },
        percent: { type: "integer", minimum: 1, maximum: 6400, description: "For 'set'. Target emulation speed percentage (1..6400)." },
        frameskip: { type: "integer", minimum: 0, maximum: 60, description: "For 'set'. Frameskip count (0..60)." },
      },
      additionalProperties: false,
    },
  },
];

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

function ok(text: string): { content: ContentBlock[] } {
  return { content: [{ type: "text" as const, text }] };
}
function tempScreenshotPath(prefix = "bizhawk-screenshot"): string {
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
function fmtHex(n: unknown): string {
  if (typeof n !== "number") return String(n);
  return `${n} (0x${n.toString(16).toUpperCase()})`;
}
function addrHex(n: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function registerTools(server: Server, bh: BizhawkServer, opts: ToolOptions = {}): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;
    return handleToolCall(name, args as Record<string, unknown>, bh, opts);
  });
}

export async function handleToolCall(
  name: string,
  p: Record<string, unknown>,
  bh: BizhawkClient,
  opts: ToolOptions = {},
): Promise<{ content: ContentBlock[] }> {
  const a = () => p.address as number;
  const dom = () => p.domain ? { domain: p.domain } : {};
  const layoutsDir = opts.layoutsDir ?? getLayoutsDir();
  const symbols = opts.symbols ?? defaultSymbols;

    switch (name) {
      case "bizhawk_ping": {
        const r = await bh.call<string>("ping");
        return ok(r);
      }

      case "bizhawk_get_info": {
        const r = await bh.call<{
          system_id?: string;
          rom_name?: string;
          rom_hash?: string;
          framecount?: number;
          paused?: boolean;
          debug_supported?: boolean;
          bizhawk_version?: string;
          memory_domains?: string[];
          current_memory_domain?: string;
          capabilities?: Record<string, boolean>;
        }>("get_info");
        const lines = [
          `System:     ${r.system_id ?? "(unavailable)"}`,
          `ROM:        ${r.rom_name ?? "(unavailable)"}`,
          `ROM hash:   ${r.rom_hash ?? "(unavailable)"}`,
          `Framecount: ${r.framecount ?? "(unavailable)"}`,
        ];
        if (typeof r.paused === "boolean") {
          lines.push(`Paused:     ${r.paused}`);
        }
        if (r.bizhawk_version) {
          lines.push(`Version:    ${r.bizhawk_version}`);
        }
        if (r.debug_supported === false) {
          const rec =
            r.system_id === "SNES" ? "BSNESv115+" :
            r.system_id === "NES" ? "NesHawk" :
            "a core with debug/register interfaces";
          lines.push(`Note:       Current core lacks debug interfaces (registers/breakpoints/disassembly). Switch ${r.system_id ?? "the system"} to ${rec} to enable debugging.`);
        }
        if (r.memory_domains?.length) {
          lines.push("");
          lines.push(`Memory domains: ${r.memory_domains.join(", ")}`);
          if (r.current_memory_domain) {
            lines.push(`Active domain (used when 'domain' is omitted): ${r.current_memory_domain}`);
          }
        }
        if (r.capabilities) {
          const missing = Object.entries(r.capabilities).filter(([, v]) => !v).map(([k]) => k);
          if (missing.length) {
            lines.push("");
            lines.push(`Missing capabilities on this BizHawk build: ${missing.join(", ")}`);
          }
        }
        return ok(lines.join("\n"));
      }

      case "bizhawk_list_memory_domains": {
        const r = await bh.call<string[]>("list_memory_domains");
        return ok("Memory domains:\n  " + r.join("\n  "));
      }

      case "bizhawk_read8":  return ok(`${addrHex(a())}: ${fmtHex(await bh.call<number>("read8", { address: a(), ...dom() }))}`);
      case "bizhawk_read16": return ok(`${addrHex(a())}: ${fmtHex(await bh.call<number>("read16", { address: a(), ...dom() }))}`);
      case "bizhawk_read32": return ok(`${addrHex(a())}: ${fmtHex(await bh.call<number>("read32", { address: a(), ...dom() }))}`);

      case "bizhawk_read_range": {
        const bytes = await bh.call<number[]>("read_range", { address: a(), length: p.length, ...dom() });
        const hex = bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
        return ok(`${addrHex(a())} [${bytes.length} bytes${p.domain ? `, ${p.domain}` : ""}]:\n${hex}`);
      }

      case "bizhawk_write8": {
        await bh.call("write8", { address: a(), value: p.value, ...dom() });
        return ok(`Wrote ${fmtHex(p.value)} → ${addrHex(a())}${p.domain ? ` (${p.domain})` : ""}`);
      }
      case "bizhawk_write16": {
        await bh.call("write16", { address: a(), value: p.value, ...dom() });
        return ok(`Wrote ${fmtHex(p.value)} → ${addrHex(a())}${p.domain ? ` (${p.domain})` : ""}`);
      }
      case "bizhawk_write32": {
        await bh.call("write32", { address: a(), value: p.value, ...dom() });
        return ok(`Wrote ${fmtHex(p.value)} → ${addrHex(a())}${p.domain ? ` (${p.domain})` : ""}`);
      }
      case "bizhawk_write_range": {
        const r = await bh.call<{ written: number }>("write_range", { address: a(), bytes: p.bytes, ...dom() });
        return ok(`Wrote ${r.written} bytes → ${addrHex(a())}${p.domain ? ` (${p.domain})` : ""}`);
      }

      case "bizhawk_search_memory": {
        const params: Record<string, unknown> = { value: p.value, width: p.width ?? "u16" };
        if (p.addresses   !== undefined) params.addresses   = p.addresses;
        if (p.start       !== undefined) params.start       = p.start;
        if (p.length      !== undefined) params.length      = p.length;
        if (p.aligned     !== undefined) params.aligned     = p.aligned;
        if (p.max_results !== undefined) params.max_results = p.max_results;
        if (p.domain      !== undefined) params.domain      = p.domain;
        const r = await bh.call<{
          mode: string;
          addresses: number[];
          count: number;
          candidates?: number;
          scanned?: number;
          truncated?: boolean;
        }>("search_memory", params);
        const width = (p.width as string) ?? "u16";
        const domLabel = p.domain ? ` in ${p.domain}` : "";
        const shown = r.addresses.length;
        const head = r.mode === "next"
          ? `${r.count} of ${r.candidates} candidate(s) still equal ${fmtHex(p.value)} (${width})${domLabel}.`
          : `${r.count} match(es) for ${fmtHex(p.value)} (${width})${domLabel} [scanned ${r.scanned} bytes].`;
        const note = r.truncated
          ? ` Showing first ${shown} — raise max_results or narrow the search to see the rest.`
          : (shown ? ` Showing all ${shown}.` : "");
        const list = shown ? "\n" + r.addresses.map((o) => addrHex(o)).join(" ") : "";
        return ok(`${head}${note}${list}`);
      }

      case "bizhawk_press_buttons": {
        await bh.call("press_buttons", { buttons: p.buttons, player: p.player ?? 1 });
        const pressed = Object.entries(p.buttons as Record<string, boolean>)
          .filter(([, v]) => v).map(([k]) => k);
        return ok(`Set joypad ${p.player ?? 1}: ${pressed.length ? pressed.join("+") : "(all released)"}`);
      }

      case "bizhawk_press_buttons_multi": {
        const players = p.players as Array<{ player: number; buttons: Record<string, boolean> }>;
        await bh.call("press_buttons_multi", { players });
        const summary = players.map((e) => {
          const pressed = Object.entries(e.buttons ?? {}).filter(([, v]) => v).map(([k]) => k);
          return `P${e.player}: ${pressed.length ? pressed.join("+") : "(none)"}`;
        }).join("; ");
        return ok(`Set ${players.length} controller(s) for next frame — ${summary}`);
      }

      case "bizhawk_play_input_sequence": {
        const params: Record<string, unknown> = { frames: p.frames };
        if (p.screenshot_every       !== undefined) params.screenshot_every       = p.screenshot_every;
        if (p.screenshot_dir         !== undefined) params.screenshot_dir         = p.screenshot_dir;
        if (p.screenshot_prefix      !== undefined) params.screenshot_prefix      = p.screenshot_prefix;
        if (p.observe_memory         !== undefined) params.observe_memory         = p.observe_memory;
        if (p.stop_on_memory_change  !== undefined) params.stop_on_memory_change  = p.stop_on_memory_change;
        const r = await bh.call<{
          played: number;
          final_framecount?: number;
          stopped_early?: boolean;
          stop_reason?: string;
          observations?: {
            frame_offset: number;
            path?: string;
            memory?: Record<string, number>;
          }[];
        }>("play_input_sequence", params);

        const obs = Array.isArray(r.observations) ? r.observations : [];
        const lines = [
          `Played ${r.played} frames. Final framecount: ${r.final_framecount ?? "(unavailable)"}.`,
        ];
        if (r.stopped_early) {
          lines.push(`Stopped early — reason: ${r.stop_reason ?? "(unspecified)"}.`);
        }
        lines.push(`Captured ${obs.length} observation${obs.length === 1 ? "" : "s"}.`);
        // Per-observation lines so the agent can correlate inline images with state
        for (let i = 0; i < obs.length; i++) {
          const o = obs[i];
          const memStr = o.memory
            ? ` memory={${Object.entries(o.memory).map(([k, v]) => `${k}=${v}`).join(", ")}}`
            : "";
          const imgStr = o.path ? ` (image ${i + 1})` : "";
          lines.push(`  obs[${i}] frame_offset=${o.frame_offset}${memStr}${imgStr}`);
        }

        // Build the multi-content response: text summary + per-observation
        // inline image blocks. We read each PNG from disk (Lua wrote it),
        // base64-encode for MCP transport.
        const content: ContentBlock[] = [
          { type: "text", text: lines.join("\n") },
        ];
        for (const o of obs) {
          if (!o.path) continue;
          try {
            const bytes = fs.readFileSync(o.path);
            content.push({
              type: "image",
              data: bytes.toString("base64"),
              mimeType: "image/png",
            });
          } catch (err) {
            content.push({
              type: "text",
              text: `(failed to read observation at frame ${o.frame_offset} from ${o.path}: ${(err as Error).message})`,
            });
          }
        }
        return { content };
      }

      case "bizhawk_pause":         await bh.call("pause");          return ok("Emulation paused");
      case "bizhawk_unpause":       await bh.call("unpause");        return ok("Emulation resumed");
      case "bizhawk_reset":         await bh.call("reset");          return ok("Core reset");
      case "bizhawk_frame_advance": {
        const f = await bh.call<number>("frame_advance", { count: p.count ?? 1 });
        return ok(`Advanced ${p.count ?? 1} frame(s). Framecount: ${f}`);
      }

      case "bizhawk_screenshot": {
        const targetPath = typeof p.path === "string" && p.path.length > 0
          ? p.path
          : tempScreenshotPath();
        const savedPath = await bh.call<string>("screenshot", { path: targetPath });
        const { image, error } = readInlinePng(savedPath);
        if (image) {
          return {
            content: [
              { type: "text", text: `Screenshot saved: ${savedPath}` },
              image,
            ],
          };
        }
        return ok(`Screenshot saved: ${savedPath}\nImage omitted: ${error}`);
      }

      case "bizhawk_list_layouts": {
        const loaded = loadLayouts(layoutsDir);
        const layouts = Array.from(loaded.layouts.values()).map((def) => ({
          name: def.name,
          system: def.system ?? null,
          groups: Object.keys(def.groups),
        }));
        return ok(JSON.stringify({ layouts, errors: loaded.errors }));
      }

      case "bizhawk_observe": {
        const layoutName = p.layout as string;
        const groupName = p.group as string;
        const wantScreenshot = Boolean(p.screenshot);

        const loaded = loadLayouts(layoutsDir);
        const { layout, group } = resolveLayoutGroup(loaded, layoutName, groupName);

        if (layout.system !== undefined) {
          let activeSystem = bh.getSystemId();
          if (activeSystem === null) {
            const info = await bh.call<{ system_id?: string }>("get_info");
            activeSystem = info.system_id ?? null;
          }
          if (activeSystem && activeSystem !== layout.system) {
            throw new Error(
              `System mismatch for layout "${layout.name}": expected "${layout.system}", loaded core is "${activeSystem}". No memory was read.`,
            );
          }
        }

        const screenshotPath = wantScreenshot ? tempScreenshotPath("bizhawk-observe") : undefined;
        const rpcParams: Record<string, unknown> = {
          fields: group.fields.map((f) => ({
            domain: f.domain,
            address: f.address,
            width: f.width,
          })),
        };
        if (screenshotPath) {
          rpcParams.screenshot_path = screenshotPath;
        }

        const res = await bh.call<{ values: number[]; screenshot_error?: string }>(
          "read_fields",
          rpcParams,
        );
        const fields: Record<string, unknown> = {};
        for (let i = 0; i < group.fields.length; i++) {
          const f = group.fields[i];
          fields[f.name] = formatFieldValue(f, res.values[i]);
        }

        const payload: Record<string, unknown> = { fields };
        const content: ContentBlock[] = [];
        let imageBlock: { type: "image"; data: string; mimeType: "image/png" } | undefined;

        if (wantScreenshot && screenshotPath) {
          payload.screenshot_path = screenshotPath;
          if (res.screenshot_error) {
            payload.screenshot_error = res.screenshot_error;
          } else {
            const { image, error } = readInlinePng(screenshotPath);
            if (image) {
              imageBlock = image;
            } else {
              payload.screenshot_error = error;
            }
          }
        }

        content.push({ type: "text", text: JSON.stringify(payload) });
        if (imageBlock) content.push(imageBlock);
        return { content };
      }

      case "bizhawk_write_layout": {
        const layoutName = p.layout as string;
        const groupName = p.group as string;
        const rawValues = p.values;
        if (typeof rawValues !== "object" || rawValues === null || Array.isArray(rawValues)) {
          throw new Error("bizhawk_write_layout requires 'values' as an object mapping field names to integers");
        }
        const entries = Object.entries(rawValues as Record<string, unknown>);
        if (entries.length === 0) {
          throw new Error("bizhawk_write_layout requires at least one field in 'values'");
        }

        const loaded = loadLayouts(layoutsDir);
        const { layout, group } = resolveLayoutGroup(loaded, layoutName, groupName);

        const fieldMap = new Map(group.fields.map((f) => [f.name, f]));
        const widthMax = (w: string): number => (w === "u8" ? 0xff : w.startsWith("u16") ? 0xffff : 0xffffffff);
        const writes: { domain: string; address: number; width: string; value: number }[] = [];
        const written: Record<string, number> = {};

        for (const [fieldName, val] of entries) {
          const def = fieldMap.get(fieldName);
          if (!def) {
            const avail = group.fields.map((f) => f.name).join(", ");
            throw new Error(`Unknown field "${fieldName}" in layout "${layout.name}" group "${groupName}". Available fields: ${avail || "(none)"}.`);
          }
          const max = widthMax(def.width);
          if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > max) {
            throw new Error(`Value ${String(val)} for field "${fieldName}" (${def.width}) must be an integer in 0..${max}.`);
          }
          writes.push({ domain: def.domain, address: def.address, width: def.width, value: val });
          written[fieldName] = val;
        }

        if (layout.system !== undefined) {
          let activeSystem = bh.getSystemId();
          if (activeSystem === null) {
            const info = await bh.call<{ system_id?: string }>("get_info");
            activeSystem = info.system_id ?? null;
          }
          if (activeSystem && activeSystem !== layout.system) {
            throw new Error(
              `System mismatch for layout "${layout.name}": expected "${layout.system}", loaded core is "${activeSystem}". No memory was written.`,
            );
          }
        }

        await bh.call<{ written: number }>("write_fields", { writes });
        return ok(JSON.stringify({ written }));
      }

      case "bizhawk_save_state": {
        const r = await bh.call<{ path: string }>("save_state", { path: p.path });
        return ok(`Saved state to ${r.path}`);
      }
      case "bizhawk_load_state": {
        const r = await bh.call<{ path: string }>("load_state", { path: p.path });
        return ok(`Loaded state from ${r.path}`);
      }

      case "bizhawk_get_registers": {
        const params: Record<string, unknown> = {};
        if (p.names !== undefined) params.names = p.names;
        const r = await bh.call<{ registers?: Record<string, number>; cycles?: number }>(
          "get_registers",
          params,
        );
        return ok(JSON.stringify({
          registers: r.registers ?? {},
          ...(r.cycles !== undefined ? { cycles: r.cycles } : {}),
        }));
      }

      case "bizhawk_set_register": {
        const r = await bh.call<{ name: string; value: number }>("set_register", {
          name: p.name,
          value: p.value,
        });
        return ok(JSON.stringify(r));
      }

      case "bizhawk_disassemble": {
        let address: number;
        if (typeof p.symbol === "string" && p.symbol.length > 0) {
          address = symbols.resolve(p.symbol);
        } else if (typeof p.address === "number" && Number.isInteger(p.address) && p.address >= 0) {
          address = p.address;
        } else {
          throw new Error("bizhawk_disassemble requires a non-negative integer 'address' or a 'symbol'");
        }
        const rawCount = typeof p.count === "number" ? Math.floor(p.count) : 16;
        const count = Math.max(1, Math.min(64, rawCount));
        const params: Record<string, unknown> = { address, count };
        if (typeof p.domain === "string" && p.domain.length > 0) params.domain = p.domain;
        const r = await bh.call<{ instructions?: { address: number; disasm: string; length: number }[] }>(
          "disassemble",
          params,
        );
        const rawInsns = Array.isArray(r.instructions) ? r.instructions : [];
        const instructions = rawInsns.map((insn, idx) => {
          const label = idx === 0
            ? symbols.formatAddress(insn.address)
            : symbols.exactLabel(insn.address);
          return label ? { ...insn, symbol: label } : insn;
        });
        return ok(JSON.stringify({ instructions }));
      }

      case "bizhawk_set_breakpoint": {
        if (p.action === "add") {
          if (p.type !== "exec" && p.type !== "read" && p.type !== "write") {
            throw new Error(`bizhawk_set_breakpoint(action='add') requires type 'exec', 'read', or 'write'`);
          }
          let address: number;
          if (typeof p.symbol === "string" && p.symbol.length > 0) {
            address = symbols.resolve(p.symbol);
          } else if (typeof p.address === "number" && Number.isInteger(p.address) && p.address >= 0) {
            address = p.address;
          } else {
            throw new Error(`bizhawk_set_breakpoint(action='add') requires a non-negative integer 'address' or a 'symbol'`);
          }
          const params: Record<string, unknown> = {
            type: p.type,
            address,
            pause_on_hit: p.pause_on_hit ?? true,
            capture_registers: p.capture_registers ?? true,
            capture_disasm: p.capture_disasm ?? false,
            once: p.once ?? false,
          };
          if (typeof p.name === "string" && p.name.length > 0) params.name = p.name;
          if (typeof p.scope === "string" && p.scope.length > 0) params.scope = p.scope;
          if (p.value !== undefined) {
            if (typeof p.value !== "number" || !Number.isInteger(p.value)) {
              throw new Error(`bizhawk_set_breakpoint(action='add') requires integer 'value'`);
            }
            params.value = p.value;
            if (p.mask !== undefined) {
              if (typeof p.mask !== "number" || !Number.isInteger(p.mask)) {
                throw new Error(`bizhawk_set_breakpoint(action='add') requires integer 'mask'`);
              }
              params.mask = p.mask;
            }
            if (p.op !== undefined) {
              const validOps = new Set(["eq", "ne", "lt", "le", "gt", "ge"]);
              if (typeof p.op !== "string" || !validOps.has(p.op)) {
                throw new Error(`bizhawk_set_breakpoint(action='add') op must be one of eq, ne, lt, le, gt, ge`);
              }
              params.op = p.op;
            }
          } else if (p.mask !== undefined || p.op !== undefined) {
            throw new Error(`bizhawk_set_breakpoint(action='add') requires 'value' when 'mask' or 'op' is set`);
          }
          const r = await bh.call("add_breakpoint", params);
          return ok(JSON.stringify(r));
        }
        if (p.action === "remove") {
          if (p.all !== true && (typeof p.id !== "string" || p.id.length === 0)) {
            throw new Error(`bizhawk_set_breakpoint(action='remove') requires 'id' or 'all: true'`);
          }
          const params: Record<string, unknown> = p.all === true ? { all: true } : { id: p.id };
          const r = await bh.call<{ removed?: string[]; remaining?: number }>("remove_breakpoint", params);
          return ok(JSON.stringify({
            removed: Array.isArray(r.removed) ? r.removed : [],
            remaining: r.remaining ?? 0,
          }));
        }
        throw new Error(`bizhawk_set_breakpoint requires action 'add' or 'remove' (got ${String(p.action)})`);
      }

      case "bizhawk_list_breakpoints": {
        const r = await bh.call<{ breakpoints?: unknown[]; scopes?: string[] }>("list_breakpoints");
        return ok(JSON.stringify({
          breakpoints: Array.isArray(r.breakpoints) ? r.breakpoints : [],
          scopes: Array.isArray(r.scopes) ? r.scopes : [],
        }));
      }

      case "bizhawk_get_breakpoint_hits": {
        const rawLimit = typeof p.limit === "number" ? Math.floor(p.limit) : 50;
        const limit = Math.max(1, Math.min(200, rawLimit));
        const clear = p.clear !== false;
        const r = await bh.call<{ hits?: Record<string, unknown>[]; dropped?: number; remaining?: number }>(
          "get_breakpoint_hits",
          { limit, clear },
        );
        const rawHits = Array.isArray(r.hits) ? r.hits : [];
        const hits = symbols.size > 0
          ? rawHits.map((h) => {
              const addr = h.addr;
              if (typeof addr !== "number") return h;
              const label = symbols.formatAddress(addr);
              return label ? { ...h, symbol: label } : h;
            })
          : rawHits;
        return ok(JSON.stringify({
          hits,
          dropped: r.dropped ?? 0,
          remaining: r.remaining ?? 0,
        }));
      }

      case "bizhawk_memory_snapshot": {
        if (p.action === "save") {
          const params: Record<string, unknown> = {};
          if (typeof p.name === "string" && p.name.length > 0) params.name = p.name;
          if (typeof p.domain === "string" && p.domain.length > 0) params.domain = p.domain;
          if (p.start !== undefined) params.start = p.start;
          if (p.length !== undefined) params.length = p.length;
          const r = await bh.call("snapshot_save", params);
          return ok(JSON.stringify(r));
        }
        if (p.action === "diff") {
          if (typeof p.name !== "string" || p.name.length === 0) {
            throw new Error("bizhawk_memory_snapshot(action='diff') requires 'name'");
          }
          const rawMax = typeof p.max_results === "number" ? Math.floor(p.max_results) : 100;
          const max_results = Math.max(1, Math.min(1000, rawMax));
          const params: Record<string, unknown> = { name: p.name, max_results };
          if (p.start !== undefined) params.start = p.start;
          if (p.length !== undefined) params.length = p.length;
          if (p.mode !== undefined) {
            const validModes = new Set(["changed", "increased", "decreased", "unchanged"]);
            if (typeof p.mode !== "string" || !validModes.has(p.mode)) {
              throw new Error("bizhawk_memory_snapshot(action='diff') mode must be changed, increased, decreased, or unchanged");
            }
            params.mode = p.mode;
          }
          const r = await bh.call<{ changes?: unknown[]; [k: string]: unknown }>("snapshot_diff", params);
          return ok(JSON.stringify({
            ...r,
            changes: Array.isArray(r.changes) ? r.changes : [],
          }));
        }
        if (p.action === "list") {
          const r = await bh.call<{ snapshots?: unknown[] }>("snapshot_list");
          return ok(JSON.stringify({
            snapshots: Array.isArray(r.snapshots) ? r.snapshots : [],
          }));
        }
        if (p.action === "delete") {
          if (p.all !== true && (typeof p.name !== "string" || p.name.length === 0)) {
            throw new Error("bizhawk_memory_snapshot(action='delete') requires 'name' or 'all: true'");
          }
          const params: Record<string, unknown> = p.all === true ? { all: true } : { name: p.name };
          const r = await bh.call<{ deleted?: string[]; remaining?: number }>("snapshot_delete", params);
          return ok(JSON.stringify({
            deleted: Array.isArray(r.deleted) ? r.deleted : [],
            remaining: r.remaining ?? 0,
          }));
        }
        throw new Error(`bizhawk_memory_snapshot requires action save, diff, list, or delete (got ${String(p.action)})`);
      }

      case "bizhawk_symbols": {
        if (p.action === "load") {
          if (typeof p.path !== "string" || p.path.length === 0) {
            throw new Error("bizhawk_symbols(action='load') requires 'path'");
          }
          return ok(JSON.stringify(symbols.loadFile(p.path, (p.format as SymbolFormat | undefined) ?? "auto")));
        }
        if (p.action === "clear") {
          symbols.clear();
          return ok(JSON.stringify({ cleared: true }));
        }
        if (p.action === "status") {
          return ok(JSON.stringify(symbols.status));
        }
        if (p.action === "lookup") {
          const rawLimit = typeof p.limit === "number" ? Math.floor(p.limit) : 20;
          const limit = Math.max(1, Math.min(100, rawLimit));
          if (typeof p.query === "string" && p.query.length > 0) {
            return ok(JSON.stringify({ matches: symbols.lookupByName(p.query, limit) }));
          }
          if (typeof p.address === "number" && Number.isInteger(p.address) && p.address >= 0) {
            return ok(JSON.stringify({ matches: symbols.lookupByAddress(p.address, limit) }));
          }
          throw new Error("bizhawk_symbols(action='lookup') requires 'query' or a non-negative integer 'address'");
        }
        throw new Error(`bizhawk_symbols requires action load, clear, status, or lookup (got ${String(p.action)})`);
      }

      case "bizhawk_mem_state": {
        if (p.action === "save") {
          const params: Record<string, unknown> = {};
          if (typeof p.name === "string" && p.name.length > 0) params.name = p.name;
          const r = await bh.call<{ name: string; frame?: number }>("mem_state_save", params);
          return ok(JSON.stringify(r));
        }
        if (p.action === "load") {
          if (typeof p.name !== "string" || p.name.length === 0) {
            throw new Error("bizhawk_mem_state(action='load') requires 'name'");
          }
          const r = await bh.call<{ name: string; frame?: number }>("mem_state_load", { name: p.name });
          return ok(JSON.stringify(r));
        }
        if (p.action === "list") {
          const r = await bh.call<{ states?: Array<{ name: string; frame?: number }> }>("mem_state_list");
          return ok(JSON.stringify({ states: Array.isArray(r.states) ? r.states : [] }));
        }
        if (p.action === "delete") {
          if (p.all !== true && (typeof p.name !== "string" || p.name.length === 0)) {
            throw new Error("bizhawk_mem_state(action='delete') requires 'name' or 'all: true'");
          }
          const params: Record<string, unknown> = p.all === true ? { all: true } : { name: p.name };
          const r = await bh.call<{ deleted?: string[]; remaining?: number }>("mem_state_delete", params);
          return ok(JSON.stringify({
            deleted: Array.isArray(r.deleted) ? r.deleted : [],
            remaining: r.remaining ?? 0,
          }));
        }
        throw new Error(`bizhawk_mem_state requires action save, load, list, or delete (got ${String(p.action)})`);
      }

      case "bizhawk_layers": {
        if (p.action === "get") {
          const r = await bh.call<{ system: string; layers: Record<string, boolean> }>("layers_get");
          return ok(JSON.stringify(r));
        }
        if (p.action === "set") {
          if (!p.layers || typeof p.layers !== "object" || Array.isArray(p.layers)) {
            throw new Error("bizhawk_layers(action='set') requires 'layers' object mapping layer names to booleans");
          }
          const entries = Object.entries(p.layers as Record<string, unknown>);
          if (entries.length === 0) {
            throw new Error("bizhawk_layers(action='set') requires at least one layer entry");
          }
          for (const [k, v] of entries) {
            if (typeof v !== "boolean") {
              throw new Error(`bizhawk_layers(action='set'): layer '${k}' value must be a boolean`);
            }
          }
          const r = await bh.call<{ system: string; layers: Record<string, boolean> }>("layers_set", { layers: p.layers });
          return ok(JSON.stringify(r));
        }
        throw new Error(`bizhawk_layers requires action get or set (got ${String(p.action)})`);
      }

      case "bizhawk_load_rom": {
        if (typeof p.path !== "string" || p.path.length === 0) {
          throw new Error("bizhawk_load_rom requires a non-empty 'path'");
        }
        if (!fs.existsSync(p.path)) {
          throw new Error(`ROM file not found: ${p.path}`);
        }
        const r = await bh.call<{
          system_id?: string;
          rom_name?: string;
          framecount?: number;
          paused?: boolean;
        }>("load_rom", { path: p.path });
        bh.setSystemId?.(r.system_id ?? null);
        return ok(JSON.stringify(r));
      }

      case "bizhawk_scan_pattern": {
        const parsed = parseBytePattern(p.pattern as string);
        const params: Record<string, unknown> = {
          bytes: parsed.bytes,
          masks: parsed.masks,
          ...dom(),
        };
        if (p.start !== undefined) params.start = p.start;
        if (p.length !== undefined) params.length = p.length;
        if (p.max_results !== undefined) params.max_results = p.max_results;
        const r = await bh.call<{
          addresses?: unknown;
          count?: number;
          scanned?: number;
          domain?: string;
          truncated?: boolean;
        }>("scan_pattern", params);
        return ok(formatPatternResult(r, symbols));
      }

      case "bizhawk_wait_for": {
        const params = await buildWaitForParams(p, {
          layoutsDir,
          validButtons: VALID_BUTTONS,
          getSystemId: async () => {
            const cached = bh.getSystemId();
            if (cached !== null) return cached;
            const info = await bh.call<{ system_id?: string }>("get_info");
            return info.system_id ?? null;
          },
        });
        const r = await bh.call("wait_for", params as unknown as Record<string, unknown>);
        return ok(JSON.stringify(r));
      }

      case "bizhawk_launch": {
        const launcher = opts.launcher;
        if (!launcher) {
          throw new Error("bizhawk_launch is unavailable: no launcher configured");
        }
        if (p.action === "status") {
          return ok(JSON.stringify(launcher.status()));
        }
        if (p.action === "stop") {
          return ok(JSON.stringify(launcher.stop()));
        }
        if (p.action === "start" || p.action === "restart") {
          if (typeof p.rom !== "string" || p.rom.length === 0) {
            throw new Error(`bizhawk_launch(action='${p.action}') requires 'rom'`);
          }
          let addr: { host: string; port: number } | null;
          if (bh.getAddress) {
            addr = bh.getAddress();
            if (!addr) {
              throw new Error("BizHawk TCP server is not listening yet");
            }
          } else {
            addr = {
              host: process.env.BIZHAWK_HOST || "127.0.0.1",
              port: Number(process.env.BIZHAWK_PORT || 8766),
            };
          }
          const launchOpts = {
            rom: p.rom,
            host: addr.host,
            port: addr.port,
            luaPath: opts.luaPath ?? DEFAULT_LUA_PATH,
            ...(p.cores !== undefined ? { cores: p.cores as Record<string, string> } : {}),
            ...(typeof p.movie === "string" && p.movie.length > 0 ? { movie: p.movie } : {}),
            ...(typeof p.exe === "string" && p.exe.length > 0 ? { exe: p.exe } : {}),
          };
          const status = p.action === "start" ? launcher.start(launchOpts) : launcher.restart(launchOpts);
          return ok(JSON.stringify(status));
        }
        throw new Error(`bizhawk_launch requires action start, stop, restart, or status (got ${String(p.action)})`);
      }

      case "bizhawk_movie": {
        if (p.action === "status") {
          const r = await bh.call("movie_status");
          return ok(JSON.stringify(r));
        }
        if (p.action === "play") {
          if (typeof p.path !== "string" || p.path.length === 0) {
            throw new Error("bizhawk_movie(action='play') requires a non-empty 'path'");
          }
          if (!fs.existsSync(p.path)) {
            throw new Error(`Movie file not found: ${p.path}`);
          }
          const r = await bh.call("movie_play", { path: p.path });
          return ok(JSON.stringify(r));
        }
        if (p.action === "stop") {
          const params: Record<string, unknown> = {};
          if (typeof p.save_changes === "boolean") params.save_changes = p.save_changes;
          const r = await bh.call("movie_stop", params);
          return ok(JSON.stringify(r));
        }
        if (p.action === "save") {
          const params: Record<string, unknown> = {};
          if (typeof p.filename === "string" && p.filename.length > 0) params.filename = p.filename;
          const r = await bh.call("movie_save", params);
          return ok(JSON.stringify(r));
        }
        if (p.action === "set_readonly") {
          if (typeof p.read_only !== "boolean") {
            throw new Error("bizhawk_movie(action='set_readonly') requires boolean 'read_only'");
          }
          const r = await bh.call("movie_set_readonly", { read_only: p.read_only });
          return ok(JSON.stringify(r));
        }
        if (p.action === "get_input") {
          if (typeof p.frame !== "number" || !Number.isInteger(p.frame) || p.frame < 0) {
            throw new Error("bizhawk_movie(action='get_input') requires non-negative integer 'frame'");
          }
          const params: Record<string, unknown> = { frame: p.frame };
          if (p.controller !== undefined) {
            if (typeof p.controller !== "number" || !Number.isInteger(p.controller) || p.controller < 1) {
              throw new Error("bizhawk_movie(action='get_input'): 'controller' must be an integer >= 1");
            }
            params.controller = p.controller;
          }
          const r = await bh.call("movie_get_input", params);
          return ok(JSON.stringify(r));
        }
        throw new Error(`bizhawk_movie requires action status, play, stop, save, set_readonly, or get_input (got ${String(p.action)})`);
      }

      case "bizhawk_speed": {
        if (p.action === "get") {
          const r = await bh.call("get_speed");
          return ok(JSON.stringify(r));
        }
        if (p.action === "set") {
          if (p.percent === undefined && p.frameskip === undefined) {
            throw new Error("bizhawk_speed(action='set') requires at least one of 'percent' or 'frameskip'");
          }
          const params: Record<string, unknown> = {};
          if (p.percent !== undefined) params.percent = p.percent;
          if (p.frameskip !== undefined) params.frameskip = p.frameskip;
          const r = await bh.call("set_speed", params);
          return ok(JSON.stringify(r));
        }
        throw new Error(`bizhawk_speed requires action get or set (got ${String(p.action)})`);
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
}
