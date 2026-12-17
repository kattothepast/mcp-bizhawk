# Milestone 2: Registers, Breakpoints, and Disassembly

## Goal

Add CPU register inspection/mutation, instruction disassembly, and bus-level execution/read/write breakpoints to `mcp-bizhawk` while keeping the standing MCP tool schema compact and preserving the inverted-socket Lua bridge.

## Constraints

- BizHawk 2.11 Lua callbacks (`event.on_bus_exec`, `event.on_bus_read`, `event.on_bus_write`) fire at the exact instruction or memory access, so they can capture exact `addr`, `val`, `flags`, `frame`, `cycle`, and registers at hit time.
- Lua cannot halt the CPU mid-instruction and wait for an MCP RPC call. Calling `client.pause()` inside a callback pauses emulation at the **end of the current frame**, where the existing `emu.yield()` idle loop takes over.
- Core support for `emu.disassemble`, `emu.setregister`, and `event.on_bus_*` varies by core. `bridge.lua` probes capabilities at startup and returns actionable errors when a core does not support an operation.

## Lua bridge (`mcp/lua/bridge.lua`)

### Capabilities

Extend `CAPS` with:
- `getregisters = emu and has(emu, "getregisters")`
- `getregister = emu and has(emu, "getregister")`
- `setregister = emu and has(emu, "setregister")`
- `totalexecutedcycles = emu and has(emu, "totalexecutedcycles")`
- `disassemble = emu and has(emu, "disassemble")`
- `available_scopes = event and has(event, "availableScopes")`
- `on_bus_exec = event and (has(event, "on_bus_exec") or has(event, "onmemoryexecute"))`
- `on_bus_read = event and (has(event, "on_bus_read") or has(event, "onmemoryread"))`
- `on_bus_write = event and (has(event, "on_bus_write") or has(event, "onmemorywrite"))`
- `unregisterbyid = event and has(event, "unregisterbyid")`
- `onexit = event and has(event, "onexit")`

### Commands

1. `get_registers(p)`
   - Optional `names` (array of strings).
   - Reads `emu.getregisters()`. If `names` is supplied, validates every requested name exists (erroring with the sorted list of available register names if not) and returns only those entries.
   - Returns `{ registers: { [name]: number }, cycles?: number }`.

2. `set_register(p)`
   - Requires `name` (string) and `value` (integer).
   - Validates `name` exists when `emu.getregisters` is available, calls `emu.setregister(name, value)`, and reads back via `emu.getregister` when available.
   - Returns `{ name, value }`.

3. `disassemble(p)`
   - Requires `address` (non-negative integer). Optional `count` (integer, default `16`, clamped `1..64`), optional `domain` (defaults to core System Bus when omitted).
   - Loops `count` times calling `emu.disassemble(pc, domain)` (note: omit second arg when `domain` is nil). Advances `pc` by `res.length` (default `1` if `length <= 0`).
   - If the first call returns `nil` or errors, returns a clear error naming the active `system_id` and `domain`.
   - Returns `{ instructions: [{ address, disasm, length }] }`.

4. `add_breakpoint(p)`
   - Requires `type` (`"exec" | "read" | "write"`) and `address` (non-negative integer).
   - Optional: `name` (string), `scope` (string, validated against `event.availableScopes()` when available), `pause_on_hit` (boolean, default `true`), `capture_registers` (boolean, default `true`), `capture_disasm` (boolean, default `false`), `once` (boolean, default `false`).
   - Registers the callback using `event.on_bus_exec` / `on_bus_read` / `on_bus_write` (falling back to `onmemoryexecute` / `onmemoryread` / `onmemorywrite` if unavailable).
   - On hit:
     - Appends `{ id, name, type, addr, val, flags, frame, cycle, registers?, disasm? }` to a bounded ring buffer (`MAX_BP_HITS = 200`). When full, drops the oldest entry and increments `bp_dropped`.
     - If `once` is true, unregisters the callback and removes it from the active breakpoint map.
     - If `pause_on_hit` is true and `CAPS.pause`, calls `do_pause()`.
   - Returns `{ id, name, type, address, scope, pause_on_hit, capture_registers, capture_disasm, once }`.

5. `remove_breakpoint(p)`
   - Either `all: true` (unregisters and clears all active breakpoints) or `id` (string).
   - Returns `{ removed: string[], remaining: number }`.

6. `list_breakpoints()`
   - Returns `{ breakpoints: [...], scopes: string[] }`.

7. `get_breakpoint_hits(p)`
   - Optional `limit` (integer, default `50`, clamped `1..200`), `clear` (boolean, default `true`).
   - Returns `{ hits: [...], dropped, remaining }`. When `clear` is true, removes the returned hits and resets `bp_dropped` to `0`.

8. Cleanup
   - If `CAPS.onexit`, registers an `event.onexit` handler that unregisters all active breakpoints so reloading `bridge.lua` never leaks hooks.

## MCP tools (`mcp/src/tools.ts`)

Add 6 tools:
1. `bizhawk_get_registers` — optional `names: string[]`.
2. `bizhawk_set_register` — `name: string`, `value: integer`.
3. `bizhawk_disassemble` — `address: integer`, optional `count` (`1..64`, default `16`), optional `domain`.
4. `bizhawk_set_breakpoint` — `action: "add" | "remove"` plus `add` or `remove` parameters.
5. `bizhawk_list_breakpoints` — returns active breakpoints and available scopes.
6. `bizhawk_get_breakpoint_hits` — optional `limit` (`1..200`, default `50`), optional `clear` (default `true`).

Normalize all Lua arrays (`instructions`, `breakpoints`, `scopes`, `hits`, `removed`) with `Array.isArray(...) ? ... : []` because `json.lua` serializes empty Lua tables as `{}`.

## Testing

- **Node (`mcp/tests/debug-tools.test.mjs`):** Mock-client unit tests for all 6 tools: schema/param validation (`action`, `type`, `count` clamping, `limit` clamping), RPC method/param forwarding, and `{}` → `[]` normalization for empty Lua tables.
- **Live EmuHawk 2.11:** Verify against an ALTTPR SNES ROM: `get_registers`, `disassemble` at `PC`, `set_breakpoint` (`exec`, `once: true`, `pause_on_hit: true`), `frame_advance`, `get_breakpoint_hits`, `list_breakpoints`, and `set_breakpoint` (`remove`, `all: true`).

## Out of scope

True mid-instruction halting and single-instruction stepping (requires a C# ExternalTool), conditional breakpoint expressions, watchpoint address ranges, and ALTTPR symbol maps.
