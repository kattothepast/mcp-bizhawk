# Milestone 2: Registers, Breakpoints, and Disassembly Implementation Plan

> **For agentic workers:** Implemented inline after user approval. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add CPU register read/write, disassembly, and snapshot-on-hit breakpoints (with optional frame-end pause) to `mcp-bizhawk`.

**Architecture:** Extend `mcp/lua/bridge.lua` with capability detection, register/disassembly handlers, and a 200-entry breakpoint hit ring buffer backed by `event.on_bus_*` callbacks. Expose 6 compact MCP tools in `mcp/src/tools.ts`, normalizing empty Lua tables (`{}`) to `[]`. Verify with `node:test` and a live EmuHawk 2.11 run.

**Tech Stack:** TypeScript (`@modelcontextprotocol/sdk` v1, Node `>=22`), Lua (BizHawk 2.11), `node:test`.

## Tasks

- [x] **Task 1: Extend `mcp/lua/bridge.lua`**
  - Add debug/event capabilities to `CAPS`.
  - Add `cmd_get_registers`, `cmd_set_register`, `cmd_disassemble`.
  - Add bounded hit ring buffer (`MAX_BP_HITS = 200`), `cmd_add_breakpoint`, `cmd_remove_breakpoint`, `cmd_list_breakpoints`, `cmd_get_breakpoint_hits`, and `event.onexit` cleanup.
  - Register all 7 new methods in `HANDLERS`.

- [x] **Task 2: Add 6 MCP tools in `mcp/src/tools.ts`**
  - Add schemas for `bizhawk_get_registers`, `bizhawk_set_register`, `bizhawk_disassemble`, `bizhawk_set_breakpoint`, `bizhawk_list_breakpoints`, `bizhawk_get_breakpoint_hits`.
  - Implement cases in `handleToolCall` with local validation and `Array.isArray` normalization for empty Lua tables.

- [x] **Task 3: Add unit tests in `mcp/tests/debug-tools.test.mjs`**
  - Test all 6 tools against the mock client (parameter forwarding, error cases, `count`/`limit` clamping, `{}` → `[]` normalization).
  - Run `npm --prefix mcp run build && npm --prefix mcp test`.

- [x] **Task 4: Live EmuHawk 2.11 verification**
  - Run against an ALTTPR SNES ROM and verify `get_registers`, `disassemble`, `set_breakpoint`, `get_breakpoint_hits`, `list_breakpoints`, and `remove_breakpoint`.
