# Milestone 6: Pattern Scan & Wait-For Condition (Parallel Multitask Design)

## Goal

Add two compact debugging tools tailored to SNES/NES ROM-hack verification while structuring implementation into **4 strictly disjoint parallel tracks** plus one tiny serial wiring step:

1. **`bizhawk_scan_pattern`** — IDA/Cheat-Engine-style byte-pattern (AOB) scan with full-byte (`??` / `?`) and nibble (`?F` / `A?`) wildcards, reusing `bulk_read_bytes` and optionally annotating matches with loaded WLA-DX symbols. (Complements the existing scalar `bizhawk_search_memory`.)
2. **`bizhawk_wait_for`** — Step frames up to `max_frames` (optionally holding controller buttons) until a memory address or layout field satisfies a condition (`eq`, `ne`, `gt`, `lt`, `gte`, `lte`, `changed`, `bit_set`, `bit_clear`) or a `pause_on_hit` breakpoint pauses execution. Preserves the emulator's paused state when done.
3. **Docs & live-test harness** — Update `mcp/README.md` for Milestones 5 & 6 (including the BizHawk 2.11 `BSNES` vs `BSNESv115+` layer quirk) and add a gated `npm run test:live` script (`mcp/scripts/live-smoke.mjs`) for repeatable live EmuHawk 2.11 verification.

## Shared RPC Contract

### `scan_pattern` (Lua)

- **Request:**
  - `bytes`: `number[]` (0..255, length 1..256)
  - `masks`: `number[]` (0..255, same length as `bytes`; `0xFF` = exact, `0x00` = wildcard, `0xF0`/`0x0F` = nibble wildcard)
  - `domain?`: `string` (defaults to current domain)
  - `start?`: `number` (integer `>= 0`, default `0`)
  - `length?`: `number` (integer `>= 1`, defaults to `domainSize - start`)
  - `max_results?`: `number` (clamped `1..SEARCH_RESULT_MAX`, default `200`)
- **Validation & caps:**
  - Reject empty `bytes`, length mismatch between `bytes` and `masks`, or `length < #bytes`.
  - Reject patterns where every mask byte is `0` (all-wildcard).
  - Reuse `SEARCH_BULK_CAP` (when `bulk_read_bytes` is available) and `SEARCH_LOOP_CAP` otherwise.
- **Matching:**
  - Reuses `bulk_read_bytes(start, length)` inside `in_domain(domain, fn)`.
  - At offset `o` (`0 .. length - patLen`), matches iff `(bytes[o + i] & masks[i]) == (patBytes[i] & masks[i])` for all `i = 1..patLen` (using Lua 5.4 `&`).
- **Response:**
  - `{ addresses: number[], count: number, scanned: number, domain: string, truncated: boolean }`

### `wait_for` (Lua)

- **Request:**
  - `domain?`: `string` (defaults to current domain)
  - `address`: `number` (non-negative integer)
  - `width?`: `"u8" | "u16" | "u16le" | "u16be" | "u32" | "u32le" | "u32be"` (default `"u8"`)
  - `op`: `"eq" | "ne" | "gt" | "lt" | "gte" | "lte" | "changed" | "bit_set" | "bit_clear"`
  - `value?`: `number` (required for all ops except `changed`)
  - `mask?`: `number` (optional bitmask applied to the read value and `value` before comparison; for `bit_set`/`bit_clear`, checks `(val & mask) == mask` / `(val & mask) == 0` when `mask` is given, else uses `value` as the mask)
  - `max_frames`: `number` (integer `1..36000`)
  - `poll_interval?`: `number` (integer `1..60`, default `1` — evaluate condition every N frames)
  - `hold_buttons?`: `Record<string, boolean>` (optional buttons applied via `joypad.set` each stepped frame)
  - `player?`: `number` (optional integer `>= 1` for `joypad.set`)
- **Behavior:**
  - Captures `start_frame` and `initial_value` using `read_memory_widthed`.
  - Records `was_paused = is_paused()`. If `was_paused`, calls `do_unpause()` before stepping and `do_pause()` in a `pcall` cleanup afterward.
  - Checks condition at frame `0` (before advancing) for non-`changed` ops; if already satisfied, returns immediately with `frames_elapsed = 0`.
  - Resets `bp_paused_during_step = false`. Loops `frame = 1..max_frames`:
    - If `hold_buttons` is set, applies `joypad.set(hold_buttons, player)`.
    - Calls `emu.frameadvance()`.
    - If `bp_paused_during_step` is true, returns `{ matched: false, reason: "breakpoint", value: current, initial_value, frames_elapsed: frame, frame: emu.framecount() }`.
    - When `frame % poll_interval == 0` or `frame == max_frames`, reads `current` and evaluates `op`. On match, returns `{ matched: true, reason: "condition", value: current, initial_value, frames_elapsed: frame, frame: emu.framecount() }`.
  - On loop exhaustion, returns `{ matched: false, reason: "timeout", value: last_value, initial_value, frames_elapsed: max_frames, frame: emu.framecount() }`.

## MCP Tools (Node)

### `bizhawk_scan_pattern`

- Params: `pattern` (string, e.g. `"A9 00 8D ?? ??"` or `"A9008D????"`), optional `domain`, `start`, `length`, `max_results`.
- Parses pattern via `parseBytePattern` (`src/pattern.ts`), forwards `bytes`/`masks` to `scan_pattern`.
- Normalizes `addresses` (`Array.isArray(x) ? x : []`).
- Annotates each returned address with nearest/exact symbol if `symbols.status.count > 0` (using `formatPatternMatches`).

### `bizhawk_wait_for`

- Params:
  - Target (either raw address **or** layout field, never both):
    - `address` (integer `>= 0`), optional `domain`, optional `width` (`u8` default)
    - OR `layout` + `group` + `field` (resolved via `resolveLayoutGroup` and system-checked against `bh.getSystemId()`, matching `bizhawk_observe`)
  - Condition: `op`, optional `value`, optional `mask`
  - Stepping: `max_frames` (1..36000), optional `poll_interval` (1..60, default 1), optional `hold_buttons` (array of valid button names or map), optional `player`
- Timeout in `BizhawkServer.getTimeoutForCall`: when `method === "wait_for"` and `typeof params.max_frames === "number"`, return `computePlayInputTimeout(params.max_frames, this.timeoutMs)` (`max(base, 1000 + max_frames * 50)`).

## Parallel Multitask File-Ownership Matrix

All 4 implementation goals own **strictly disjoint files** and can run concurrently with zero merge conflicts:

| Track | Goal | Files Owned (Create/Edit Only) |
| --- | --- | --- |
| **Goal 1** | Pattern parser, formatter & unit tests | `mcp/src/pattern.ts`, `mcp/tests/pattern.test.mjs` |
| **Goal 2** | Wait-for validator, layout resolver & unit tests | `mcp/src/wait-for.ts`, `mcp/tests/wait-for.test.mjs` |
| **Goal 3** | Lua bridge handlers (`scan_pattern`, `wait_for`) | `mcp/lua/bridge.lua` |
| **Goal 4** | Docs sync (M5 + M6) & gated live smoke runner | `mcp/README.md`, `mcp/scripts/live-smoke.mjs` |
| **Final (serial)** | Wire tools, timeout, `package.json` script & integration tests | `mcp/src/tools.ts`, `mcp/src/bizhawk.ts`, `mcp/package.json` |

### Key Module Exports (Contract Between Parallel Tracks & Final Wiring)

- **`mcp/src/pattern.ts`:**
  - `export interface ParsedPattern { bytes: number[]; masks: number[]; }`
  - `export function parseBytePattern(input: string): ParsedPattern`
  - `export function formatPatternResult(raw: { addresses?: unknown; count?: number; scanned?: number; domain?: string; truncated?: boolean }, symbols?: SymbolTable): string`
- **`mcp/src/wait-for.ts`:**
  - `export const WAIT_OPS = ["eq", "ne", "gt", "lt", "gte", "lte", "changed", "bit_set", "bit_clear"] as const;`
  - `export type WaitOp = (typeof WAIT_OPS)[number];`
  - `export interface WaitForRpcParams { domain?: string; address: number; width: string; op: WaitOp; value?: number; mask?: number; max_frames: number; poll_interval: number; hold_buttons?: Record<string, boolean>; player?: number; }`
  - `export async function buildWaitForParams(p: Record<string, unknown>, opts: { layoutsDir: string; validButtons: readonly string[]; getSystemId: () => Promise<string | null> }): Promise<WaitForRpcParams>`
- **`mcp/scripts/live-smoke.mjs`:**
  - Reads `BIZHAWK_EXE` (default `C:\Users\cody\Projects\bizhawk-mcp\EmuHawk.exe`) and `BIZHAWK_TEST_ROM` (plus optional `BIZHAWK_TEST_ROM_2`).
  - Exits cleanly with a clear skip/usage message if `BIZHAWK_TEST_ROM` is unset or `BIZHAWK_EXE` is missing.
  - Generates a temp config, launches EmuHawk on `BSNES` (or `BSNESv115+`), verifies `get_info`, `mem_state`, `layers`, `scan_pattern` (on ROM header / reset vector bytes), `wait_for` (frame counter / WRAM), and optional `load_rom`, then kills EmuHawk and removes temp files.

## Testing & Verification

- Unit tests (`npm test`):
  - `tests/pattern.test.mjs`: hex spacing, compact hex, `??`/`?` full wildcards, `?F`/`A?` nibble wildcards, invalid characters, empty/all-wildcard/over-length rejection, symbol annotation, empty Lua `{}` normalization.
  - `tests/wait-for.test.mjs`: raw address vs layout field resolution, mutual exclusion, missing `value` for non-`changed` ops, invalid `op`/`width`/`max_frames`/`hold_buttons`, system mismatch check, `bit_set`/`bit_clear` mask rules.
  - Existing 28 tests continue to pass, plus a timeout test in `bizhawk.test.mjs` if helpful (or covered by `wait-for.test.mjs`).
- Live verification: `npm run test:live` against EmuHawk 2.11 with an ALTTPR `.sfc` ROM (and optional second `.sfc`).
