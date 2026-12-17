# Milestone 5: Fast Rollback, Lifecycle & Graphics Debugging Implementation Plan

> **For agentic workers:** Implemented inline after user approval. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `bizhawk_mem_state`, `bizhawk_layers`, `bizhawk_load_rom`, and the `bizhawk_get_info` debug-core hint.

**Architecture:** Extend `mcp/lua/bridge.lua` with `memorysavestate`, `snes`/`nes` layer helpers, `client.openrom` (clearing stale per-ROM state), and `debug_supported` in `get_info`. Expose the 3 compact tools in `mcp/src/tools.ts`. Verify with `node:test` and live EmuHawk 2.11.

**Tech Stack:** TypeScript (`@modelcontextprotocol/sdk` v1, Node `>=22`), Lua (BizHawk 2.11), `node:test`.

## Tasks

- [x] **Task 1: Extend `mcp/lua/bridge.lua` with `mem_state_*`, `layers_*`, `load_rom`, and `debug_supported`**
- [x] **Task 2: Add `bizhawk_mem_state`, `bizhawk_layers`, `bizhawk_load_rom`, and `bizhawk_get_info` hint in `mcp/src/tools.ts`**
- [x] **Task 3: Add `mcp/tests/lifecycle-and-gfx.test.mjs`, build, and run `npm test`**
- [x] **Task 4: Run live EmuHawk 2.11 verification**
