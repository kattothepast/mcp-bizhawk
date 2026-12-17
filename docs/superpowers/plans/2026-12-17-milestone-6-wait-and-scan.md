# Milestone 6: Pattern Scan & Wait-For Condition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:dispatching-parallel-agents` (Tasks 1–4 run concurrently with disjoint file ownership), then run Task 5 serially for final wiring and verification. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add `bizhawk_scan_pattern` (AOB byte-pattern scan with wildcards), `bizhawk_wait_for` (step frames until a memory/layout condition or breakpoint hits), sync `mcp/README.md` for Milestones 5–6, and add a gated `npm run test:live` smoke runner.

**Architecture:** Isolate new Node logic into `src/pattern.ts` and `src/wait-for.ts`, add `scan_pattern` and `wait_for` handlers to `lua/bridge.lua`, and add `README.md` + `scripts/live-smoke.mjs` updates — 4 strictly disjoint parallel tracks with zero overlapping files. A single short serial step wires the 2 tools into `src/tools.ts`, extends `getTimeoutForCall` in `src/bizhawk.ts`, adds `"test:live"` to `package.json`, and runs `npm run build && npm test` plus live EmuHawk 2.11 verification.

**Tech Stack:** TypeScript (`@modelcontextprotocol/sdk` v1, Node `>=22`, ESM with `.js` import extensions), Lua 5.4 (BizHawk 2.11), `node:test`.

## Global Constraints

- Explicit absolute paths under `C:\Users\cody\Projects\bizhawk-mcp\mcp`.
- Do **not** commit changes (the user reviews and asks to commit after the milestone).
- Always normalize Lua empty-table arrays with `Array.isArray(x) ? x : []` in TypeScript.
- In Lua, never use `cond and bool_fn() or nil` when `bool_fn()` can return `false`; use explicit `if` statements.
- In Lua, `emu.frameadvance()` while paused blocks forever; call `do_unpause()` before stepping (inside `pcall`) and `do_pause()` afterward when `was_paused`.
- Each parallel worker (Tasks 1–4) must **only** create/edit its own listed files.

---

### Task 1 (Parallel): Pattern Parser, Formatter & Unit Tests

**Files:**
- Create: `C:\Users\cody\Projects\bizhawk-mcp\mcp\src\pattern.ts`
- Create: `C:\Users\cody\Projects\bizhawk-mcp\mcp\tests\pattern.test.mjs`

**Interfaces:**
- Consumes: `SymbolTable` (`symbols.size`, `symbols.formatAddress(addr)`) from `./symbols.js`.
- Produces:
  - `export interface ParsedPattern { bytes: number[]; masks: number[]; }`
  - `export function parseBytePattern(input: string): ParsedPattern`
  - `export function formatPatternResult(raw: { addresses?: unknown; count?: number; scanned?: number; domain?: string; truncated?: boolean }, symbols?: SymbolTable): string`

- [x] **Step 1:** Implement `mcp/src/pattern.ts`:
  - `parseBytePattern(input)`:
    - Trim input; reject empty string.
    - Strip whitespace/commas (`/\s+|,/`). Support both space-separated tokens (`"A9 00 8D ?? ? ?F A?"`) and compact contiguous hex (`"A9008D????"`). Note: single `?` token in whitespace-separated mode means full wildcard `??`.
    - For each 2-char token (or chunked pair in compact mode — reject odd length > 1):
      - Validate each char is `[0-9a-fA-F?]`.
      - High nibble: `?` → mask `0x00`, val `0x00`; hex `h` → mask `0xF0`, val `parseInt(h, 16) << 4`.
      - Low nibble: `?` → mask `0x00`, val `0x00`; hex `l` → mask `0x0F`, val `parseInt(l, 16)`.
      - `byte = hiVal | loVal`, `mask = hiMask | loMask`.
    - Enforce length `1..256` and at least one non-zero mask byte (reject all-wildcard patterns).
  - `formatPatternResult(raw, symbols?)`:
    - Normalize `addresses = Array.isArray(raw.addresses) ? raw.addresses : []`.
    - If `symbols && symbols.size > 0`, map each address `a` to `{ address: a, hex: "0x" + a.toString(16).toUpperCase(), symbol: symbols.formatAddress(a) ?? null }`; otherwise return `{ addresses, count, scanned, domain, truncated }` as JSON (matching the rest of `tools.ts`!). Always include `addresses` array; when symbols are loaded, include `matches` array of annotated entries alongside `addresses` so callers can rely on `addresses` in both cases.
- [x] **Step 2:** Write `mcp/tests/pattern.test.mjs` covering spaced hex, compact hex, lowercase, `??` and single `?`, `?F`/`A?` nibble wildcards, empty/odd-length/invalid-char/over-256/all-wildcard errors, empty Lua `{}` normalization, and symbol annotation with `SymbolTable`.
- [x] **Step 3:** Run `npx --prefix C:\Users\cody\Projects\bizhawk-mcp\mcp tsc --noEmit` (or `npm --prefix ... run build && node --test tests/pattern.test.mjs`).

---

### Task 2 (Parallel): Wait-For Validator, Layout Resolver & Unit Tests

**Files:**
- Create: `C:\Users\cody\Projects\bizhawk-mcp\mcp\src\wait-for.ts`
- Create: `C:\Users\cody\Projects\bizhawk-mcp\mcp\tests\wait-for.test.mjs`

**Interfaces:**
- Consumes: `loadLayouts`, `resolveLayoutGroup`, `VALID_WIDTHS` from `./layouts.js`.
- Produces:
  - `export const WAIT_OPS = ["eq", "ne", "gt", "lt", "gte", "lte", "changed", "bit_set", "bit_clear"] as const;`
  - `export type WaitOp = (typeof WAIT_OPS)[number];`
  - `export const WAIT_WIDTHS = ["u8", "u16", "u16le", "u16be", "u32", "u32le", "u32be"] as const;`
  - `export interface WaitForRpcParams { domain?: string; address: number; width: string; op: WaitOp; value?: number; mask?: number; max_frames: number; poll_interval: number; hold_buttons?: Record<string, boolean>; player?: number; }`
  - `export async function buildWaitForParams(p: Record<string, unknown>, opts: { layoutsDir: string; validButtons: readonly string[]; getSystemId: () => Promise<string | null> }): Promise<WaitForRpcParams>`

- [x] **Step 1:** Implement `mcp/src/wait-for.ts`:
  - Validate target mutual exclusion: either `address` (non-negative integer) OR `layout` + `group` + `field` (all non-empty strings), never both and never partial layout keys.
  - For raw address: validate optional `width` in `WAIT_WIDTHS` (default `"u8"`), optional `domain` (non-empty string).
  - For layout field: call `resolveLayoutGroup(loadLayouts(opts.layoutsDir), layout, group)`, check `layout.system` against `await opts.getSystemId()` (throw clear mismatch error if `layout.system` is set and differs), find `field` by `name` in `group.fields` (throw listing available field names if missing), extract `{ domain: f.domain, address: f.address, width: f.width }`.
  - Validate `op` in `WAIT_OPS`.
  - For `op !== "changed"`: require integer `value >= 0` (for `bit_set`/`bit_clear`, `value` is optional if `mask` is provided as a positive integer).
  - Optional `mask`: integer `>= 0`.
  - Validate `max_frames`: integer `1..36000`.
  - Validate optional `poll_interval`: integer `1..60` (default `1`).
  - Validate optional `hold_buttons`: accept either `string[]` (converted to `{ [btn]: true }`) or `Record<string, boolean>`; every button key must be in `opts.validButtons`. Reject empty array/object or non-boolean values.
  - Validate optional `player`: integer `>= 1`.
- [x] **Step 2:** Write `mcp/tests/wait-for.test.mjs` covering raw address defaults, all layout field resolution + system mismatch + unknown field, mutual exclusion errors, missing `value` for `eq`, `changed` without `value`, `bit_set`/`bit_clear` with `mask` vs `value`, `max_frames`/`poll_interval` bounds, `hold_buttons` array & object & invalid button rejection.
- [x] **Step 3:** Run `npm --prefix C:\Users\cody\Projects\bizhawk-mcp\mcp run build && node --test C:\Users\cody\Projects\bizhawk-mcp\mcp\tests\wait-for.test.mjs`.

---

### Task 3 (Parallel): Lua Bridge Handlers (`scan_pattern`, `wait_for`)

**Files:**
- Modify: `C:\Users\cody\Projects\bizhawk-mcp\mcp\lua\bridge.lua`

**Interfaces:**
- Consumes existing `bridge.lua` helpers: `CAPS`, `in_domain`, `bulk_read_bytes`, `read_memory_widthed`, `SEARCH_BULK_CAP`, `SEARCH_LOOP_CAP`, `SEARCH_RESULT_MAX`, `is_paused`, `do_pause`, `do_unpause`, `bp_paused_during_step`, `HANDLERS`.
- Produces RPC methods registered in `HANDLERS`: `scan_pattern` and `wait_for`.

- [x] **Step 1:** Add `cmd_scan_pattern(p)` right after `cmd_search_memory`:
  - Validate `p.bytes` and `p.masks` are non-empty tables of equal length `1..256`, every entry is a number `0..255`, and at least one mask is `~= 0`. Pre-mask `pat[i] = p.bytes[i] & p.masks[i]`.
  - Resolve `start` (`>= 0`, default `0`), `length` (default `domainSize - start`), check `length >= pat_len`, enforce `SEARCH_BULK_CAP` / `SEARCH_LOOP_CAP`, clamp `max_results` to `1..SEARCH_RESULT_MAX` (default `200`).
  - Inside `in_domain(p.domain, ...)`, use `bulk_read_bytes(start, length)` (falling back to `memory.read_u8(start + o)` if `nil`).
  - Scan `o = 0 .. length - pat_len`, comparing `(b & masks[i]) == pat[i]`. Record `start + o` up to `cap`, track `total`.
  - Return `{ addresses = matches, count = total, scanned = length, domain = p.domain or (CAPS.memory_get_currentmemorydomain and memory.getcurrentmemorydomain() or ""), truncated = total > #matches }`.
- [x] **Step 2:** Add helper `eval_wait_op(op, cur, initial, value, mask)` and `cmd_wait_for(p)` after `cmd_play_input_sequence` (or near `cmd_load_rom` where `bp_paused_during_step` is in scope — **verify `bp_paused_during_step` declaration line first!**):
  - Validate `CAPS.frameadvance`, `p.address`, `p.op`, `p.max_frames` (`1..36000`), `p.poll_interval` (`1..60`, default `1`), and `CAPS.joypad_set` if `p.hold_buttons` is provided.
  - Capture `initial = read_memory_widthed(p.domain, p.address, p.width or "u8")`.
  - For `op ~= "changed"`, check `eval_wait_op` before advancing; if true, return `{ matched = true, reason = "condition", value = initial, initial_value = initial, frames_elapsed = 0, frame = emu.framecount() }`.
  - Save `was_paused = is_paused()`. Reset `bp_paused_during_step = false`. If `was_paused`, call `do_unpause()`.
  - Wrap loop `for f = 1, max_frames do` in `pcall`; in `finally`-style cleanup, if `was_paused`, call `do_pause()`.
  - Each frame: apply `joypad.set(p.hold_buttons, p.player)` if set; call `emu.frameadvance()`; check `bp_paused_during_step` → return `reason = "breakpoint"`; if `f % poll == 0 or f == max_frames`, read `cur` and evaluate `eval_wait_op` → return `reason = "condition"`.
  - After loop, return `matched = false, reason = "timeout"`.
- [x] **Step 3:** Register `scan_pattern = cmd_scan_pattern` and `wait_for = cmd_wait_for` in `HANDLERS`.

---

### Task 4 (Parallel): Docs Sync (M5 + M6) & Gated Live Smoke Runner

**Files:**
- Modify: `C:\Users\cody\Projects\bizhawk-mcp\mcp\README.md`
- Create: `C:\Users\cody\Projects\bizhawk-mcp\mcp\scripts\live-smoke.mjs`

- [x] **Step 1:** Read `mcp/README.md` and update the fork additions / tools table to document:
  - Milestone 5: `bizhawk_mem_state`, `bizhawk_layers` (noting BizHawk 2.11 `BSNES` vs `BSNESv115+`/`Snes9x` quirk), `bizhawk_load_rom`, and the `bizhawk_get_info` debug-core hint.
  - Milestone 6: `bizhawk_scan_pattern`, `bizhawk_wait_for`, and the `npm run test:live` smoke script (`BIZHAWK_EXE`, `BIZHAWK_TEST_ROM`, optional `BIZHAWK_TEST_ROM_2`).
- [x] **Step 2:** Create `mcp/scripts/live-smoke.mjs` (ESM, Node `>=22`):
  - If `process.env.BIZHAWK_TEST_ROM` is unset or `BIZHAWK_EXE` (default `C:\Users\cody\Projects\bizhawk-mcp\EmuHawk.exe`) does not exist, print a short usage message and exit `0`.
  - Generate a fresh temp config via `EmuHawk.exe --config=<tmp>` (wait for `MainWindowHandle` or 2s fallback via PowerShell `CloseMainWindow`), set `PreferredCores.SNES = "BSNES"`.
  - Launch EmuHawk with `--config`, `--socket_ip=127.0.0.1`, `--socket_port=<ephemeral>`, `--lua=<bridge.lua>`, and `BIZHAWK_TEST_ROM`.
  - Verify `get_info` (`debug_supported: true`), `bizhawk_mem_state` save/advance/load/delete, `bizhawk_layers` toggle/restore, `bizhawk_scan_pattern` (read 4 bytes from `CARTROM` or `ROM` / `WRAM` and scan for them with a `??` wildcard), `bizhawk_wait_for` (e.g. `eq` immediate match at `frames_elapsed: 0`, and `timeout` after 3 frames on an impossible condition), and if `BIZHAWK_TEST_ROM_2` is set, `bizhawk_load_rom`.
  - Always terminate `EmuHawk` and remove temp config files in `finally`.

---

### Task 5 (Serial, after Tasks 1–4): Final Wiring & Verification

**Files:**
- Modify: `C:\Users\cody\Projects\bizhawk-mcp\mcp\src\tools.ts`
- Modify: `C:\Users\cody\Projects\bizhawk-mcp\mcp\src\bizhawk.ts`
- Modify: `C:\Users\cody\Projects\bizhawk-mcp\mcp\package.json`

- [x] **Step 1:** In `src/bizhawk.ts`, extend `getTimeoutForCall` so `method === "wait_for"` with numeric `params.max_frames` returns `computePlayInputTimeout(params.max_frames, this.timeoutMs)`.
- [x] **Step 2:** In `src/tools.ts`, import `parseBytePattern`/`formatPatternResult` from `./pattern.js` and `buildWaitForParams`/`WAIT_OPS`/`WAIT_WIDTHS` from `./wait-for.js`; add `bizhawk_scan_pattern` and `bizhawk_wait_for` tool definitions and switch cases.
- [x] **Step 3:** In `package.json`, add `"test:live": "node scripts/live-smoke.mjs"`.
- [x] **Step 4:** Run `npm --prefix C:\Users\cody\Projects\bizhawk-mcp\mcp run build && npm --prefix C:\Users\cody\Projects\bizhawk-mcp\mcp test`, plus `BIZHAWK_TEST_ROM=... npm --prefix C:\Users\cody\Projects\bizhawk-mcp\mcp run test:live`.
