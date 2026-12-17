# Milestone 4: ALTTPR Edit-Verification Workflow & Docs Implementation Plan

> **For agentic workers:** Implemented inline after user approval. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `bizhawk_write_layout`, ship `layouts/alttpr.json` and `docs/skills/bizhawk-alttpr/SKILL.md`, and update `README.md`.

**Architecture:** Mirror `read_fields` with `write_fields` in `mcp/lua/bridge.lua`, expose `bizhawk_write_layout` in `mcp/src/tools.ts`, add the JSON layout and skill doc, update `mcp/README.md`, and add unit + live EmuHawk tests.

**Tech Stack:** TypeScript (`@modelcontextprotocol/sdk` v1, Node `>=22`), Lua (BizHawk 2.11), `node:test`.

## Tasks

- [x] **Task 1: Add `write_fields` to `mcp/lua/bridge.lua`**
- [x] **Task 2: Add `bizhawk_write_layout` to `mcp/src/tools.ts`**
- [x] **Task 3: Add `mcp/layouts/alttpr.json` and `mcp/docs/skills/bizhawk-alttpr/SKILL.md`**
- [x] **Task 4: Update `mcp/README.md`**
- [x] **Task 5: Add unit tests, build, run `npm test`, and verify live on EmuHawk 2.11 (`BSNESv115+`)**
