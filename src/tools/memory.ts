import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { formatPatternResult, parseBytePattern } from "../pattern.js";
import {
  addrHex,
  DOMAIN_PARAM_DESC,
  fmtHex,
  ok,
  type ToolContext,
  type ToolResult,
} from "./shared.js";

const ADDRESS_PARAM_DESC = (widthBytes: number) =>
  `Byte offset within the chosen memory domain. Per-domain offsets are 0-based and INDEPENDENT ` +
  `of system bus addresses (e.g. SNES WRAM uses 0x09C6, NOT 0x7E09C6). Reads ${widthBytes} ` +
  `consecutive byte${widthBytes === 1 ? "" : "s"} starting here. Returns an error if address < 0 ` +
  `or address + ${widthBytes} exceeds the domain's size.`;

export const MEMORY_TOOLS: Tool[] = [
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

  // ── Memory search & snapshots ─────────────────────────────────────────────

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
];

export async function handleMemoryTool(
  name: string,
  p: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const { bh, symbols } = ctx;
  const a = () => p.address as number;
  const dom = () => (p.domain ? { domain: p.domain } : {});

  switch (name) {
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

    default:
      return null;
  }
}
