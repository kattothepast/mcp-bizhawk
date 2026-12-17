# Milestone 3: RAM Hunting & Symbol-Aware Debugging

## Goal

Add Lua-side memory snapshots/diffs, WLA-DX / Asar / RGBDS `.sym` symbol loading (with automatic address annotation and lookup), and Lua-side value/mask breakpoint filters while adding only two new MCP tools (`bizhawk_memory_snapshot` and `bizhawk_symbols`).

## 1. Memory snapshots & diff (`mcp/lua/bridge.lua`, `bizhawk_memory_snapshot`)

- Stored in Lua memory (`mem_snapshots[name] = { name, domain, start, length, bytes }`).
- Uses `bulk_read_bytes` when available (16 MB cap) and falls back to `memory.read_u8` loop (256 KB cap), reusing the existing constants and helper.
- Up to `MAX_SNAPSHOTS = 16` retained snapshots; saving to an existing name overwrites it cleanly; exceeding 16 with a new name returns an error telling the caller to delete an existing snapshot first. Cleared on `event.onexit`.
- Lua commands:
  - `snapshot_save(p)`: optional `domain` (defaults to current domain), `start` (default `0`), `length` (default `size - start`), optional `name` (defaults to `snap-1`, `snap-2`, …). Returns `{ name, domain, start, length }`.
  - `snapshot_diff(p)`: requires `name`. Optional `start` (default `snap.start`), `length` (default remainder of snapshot), `mode` (`"changed" | "increased" | "decreased" | "unchanged"`, default `"changed"`), `max_results` (`1..1000`, default `100`). Returns `{ name, domain, start, length, mode, total_matches, truncated, changes: [{ address, before, after, delta }] }`.
  - `snapshot_list()`: returns `{ snapshots: [{ name, domain, start, length }] }`.
  - `snapshot_delete(p)`: `all: true` or `name`. Returns `{ deleted: string[], remaining: number }`.

## 2. WLA-DX / Asar / RGBDS `.sym` symbols (`mcp/src/symbols.ts`, `bizhawk_symbols`)

- Pure Node-side store (`SymbolTable`).
- Optional `BIZHAWK_SYMBOLS` env var loaded at startup in `mcp/src/index.ts`; missing/invalid file logs to stderr without crashing.
- Parses `[labels]` section (and headerless lines before any `[section]` header):
  - `BB:AAAA Name` → `(bank << 16) | offset`
  - `AAAAAA Name` → 24-bit integer address
  - Ignores blank lines, `;` comments (full-line and trailing), and other `[section]` blocks (`[definitions]`, `[breakpoints]`, `[comments]`, etc.).
- Nearest-label formatting: exact match returns `"Name"`; otherwise nearest prior label within `0x100` bytes returns `"Name+0xN"`.
- Tool `bizhawk_symbols`:
  - `action: "load"` (`path`) → `{ path, count }`
  - `action: "clear"` → `{ cleared: true }`
  - `action: "status"` → `{ path, count }`
  - `action: "lookup"` (`query` or `address`, optional `limit` `1..100` default `20`) → `{ matches: [{ name, address, offset? }] }`.
- Integration with existing tools:
  - `bizhawk_disassemble`: optional `symbol` (alternative to `address`). Annotates each instruction with `symbol` on exact match; first instruction also uses nearest prior label within `0x100`.
  - `bizhawk_set_breakpoint` (`action: "add"`): optional `symbol` (alternative to `address`).
  - `bizhawk_get_breakpoint_hits`: annotates each hit with `symbol` (exact or `Name+0xN` within `0x100`) when symbols are loaded.

## 3. Filtered breakpoints (`mcp/lua/bridge.lua`, `bizhawk_set_breakpoint`)

- Optional params on `action: "add"`:
  - `value` (integer): required to enable filtering.
  - `mask` (integer, optional): applied with Lua 5.4 `&` to both sides before comparing.
  - `op` (`"eq" | "ne" | "lt" | "le" | "gt" | "ge"`, default `"eq"`).
- Evaluated inside the Lua callback before allocating a hit entry, reading registers/disasm, or calling `do_pause()`.
- If a core passes `val == nil`, a value filter evaluates to false (does not trigger).

## 4. Testing

- `mcp/tests/symbols.test.mjs`: parser, lookup, nearest-label formatting, and integration with `disassemble`, `set_breakpoint`, and `get_breakpoint_hits`.
- `mcp/tests/memory-and-filters.test.mjs`: `bizhawk_memory_snapshot` actions, clamping, `{}` → `[]` normalization, and breakpoint filter validation/forwarding.
- Live EmuHawk 2.11 (`BSNESv115+` + ALTTPR ROM): snapshot/diff, `.sym` lookup + annotation on `00:98AB`, and filtered `write` breakpoint.
