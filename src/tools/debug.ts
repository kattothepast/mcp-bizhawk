import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { SYMBOL_FORMATS, type SymbolFormat } from "../symbols.js";
import { ok, type ToolContext, type ToolResult } from "./shared.js";

export const DEBUG_TOOLS: Tool[] = [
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
];

export async function handleDebugTool(
  name: string,
  p: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const { bh, symbols } = ctx;

  switch (name) {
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

    default:
      return null;
  }
}
