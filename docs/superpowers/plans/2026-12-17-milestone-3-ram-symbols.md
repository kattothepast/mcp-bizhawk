# Milestone 3: RAM Hunting & Symbol-Aware Debugging Implementation Plan

> **For agentic workers:** Implemented inline after user approval. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Lua-side memory snapshots/diffs, WLA-DX `.sym` symbol support, and filtered breakpoints to `mcp-bizhawk`.

**Architecture:** Extend `mcp/lua/bridge.lua` with `snapshot_save/diff/list/delete` and Lua 5.4 `&` value/mask filters in `add_breakpoint`. Add `mcp/src/symbols.ts` for WLA-DX `.sym` parsing and nearest-label lookup, wire `BIZHAWK_SYMBOLS` in `mcp/src/index.ts`, and expose `bizhawk_memory_snapshot` + `bizhawk_symbols` + existing-tool integrations in `mcp/src/tools.ts`.

**Tech Stack:** TypeScript (`@modelcontextprotocol/sdk` v1, Node `>=22`), Lua 5.4 (BizHawk 2.11), `node:test`.

## Tasks

- [x] **Task 1: Add `mcp/src/symbols.ts` and `BIZHAWK_SYMBOLS` startup load in `mcp/src/index.ts`**
- [x] **Task 2: Extend `mcp/lua/bridge.lua` with memory snapshots/diff and filtered breakpoints**
- [x] **Task 3: Add `bizhawk_memory_snapshot`, `bizhawk_symbols`, and existing-tool hooks in `mcp/src/tools.ts`**
- [x] **Task 4: Add unit tests (`symbols.test.mjs`, `memory-and-filters.test.mjs`), build, and run `npm test`**
- [x] **Task 5: Run live EmuHawk 2.11 (`BSNESv115+`) verification**
