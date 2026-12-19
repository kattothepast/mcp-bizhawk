---
name: bizhawk-alttpr
description: Use when testing, verifying, or debugging A Link to the Past / ALTTPR (or SNES/NES) ROM edits through the mcp-bizhawk MCP server. Keeps context usage low via layouts, memory snapshot diffs, and WLA-DX .sym labels.
---

# Debugging ALTTPR with `mcp-bizhawk`

## 1. Launch & core setup

- BizHawk 2.11 defaults SNES to `Snes9x`, which does **not** expose registers, disassembly, or bus breakpoints.
- Prefer `bizhawk_launch` with `cores: { SNES: "BSNESv115+" }`, `mute: true`, `wait_ready: true`, and `reuse: true` (the main window starts hidden by default; pass `visible: true` only when you need to inspect a popup/dialog). For repeated scripts or multi-turn workflows, run the server in persistent HTTP mode (`npm run start:http`) so EmuHawk stays open across calls.
  - Note: for `bizhawk_layers` on SNES, use `BSNES` instead of `BSNESv115+`.
  - To switch ROMs without relaunching EmuHawk, call `bizhawk_load_rom`.
- If launching manually instead:
  ```powershell
  EmuHawk.exe --socket_ip=127.0.0.1 --socket_port=8766 --lua=<path-to-mcp>\lua\bridge.lua <rom.sfc>
  ```
- The bridge **pauses on load** (`hold-while-idle`) and yields between polls so the game never drifts while you think. `bizhawk_frame_advance`, `bizhawk_play_input_sequence`, and `bizhawk_wait_for` unpause temporarily, step, and restore pause automatically.

## 2. Keep turns, latency, and token usage low

1. **Read named groups, not raw RAM dumps:** Call `bizhawk_list_layouts` once if needed, then `bizhawk_observe` on a single group of `alttpr` (`core`, `link`, `vitals`, `items`, `equipment`, `progress`). Only set `screenshot: true` when visual verification actually helps. Pass `raw: true` when you don't need enum/bitfield formatting.
2. **Write via layouts:** Use `bizhawk_write_layout` (e.g. set `rupees` and `rupees_target`, grant `hookshot`, top off `hp`/`magic`) instead of computing raw WRAM offsets. For >4 contiguous raw bytes, use `bizhawk_read_range` / `bizhawk_write_range`.
3. **Batch stepping & skip throttling:** Never loop `bizhawk_press_buttons` + `bizhawk_frame_advance(1)`. Use `bizhawk_play_input_sequence` (with `observe_memory`, `stop_on_memory_change`, and `screenshot_every` only when needed) or `bizhawk_wait_for` (with `hold_buttons` and `poll_interval`). Pass **`fast: true`** on multi-frame calls to unthrottle (`emu.limitframerate(false)`) and auto-restore afterward, or launch with `unthrottled: true` for long boot/test runs.
4. **Hunt unknown addresses with snapshots:** Instead of calling `bizhawk_read_range` repeatedly, call `bizhawk_memory_snapshot` (`save`) → trigger the behavior → `bizhawk_memory_snapshot` (`diff` with `mode: "changed" | "increased" | "decreased"` and a tight `max_results`). Delete snapshots when done.
5. **Filter registers & breakpoints:** Pass `names: ["A", "X", "Y", "PC"]` to `bizhawk_get_registers` once you know the core's register names. On hot addresses, pass `value`, `mask`, and `op` to `bizhawk_set_breakpoint` so Lua drops non-matching hits before allocating or pausing.

## 3. Symbols & breakpoints

- If your build outputs a WLA-DX / Asar `.sym` file, load it once with `bizhawk_symbols` (`action: "load"`, `path`) or pass `BIZHAWK_SYMBOLS`.
- After loading, pass `symbol` instead of `address` to `bizhawk_disassemble` and `bizhawk_set_breakpoint`, and use `bizhawk_symbols` (`lookup`) to search labels without reading the whole file into context.
- **Pause timing:** Breakpoint callbacks capture exact `addr`, `val`, `registers`, `frame`, and `cycle` at the **hit instant**, while `pause_on_hit: true` pauses at the **end of the current frame**. `bizhawk_frame_advance` and `bizhawk_play_input_sequence` stop early on the frame a `pause_on_hit` breakpoint triggers.
- **SNES bus addressing:** `WRAM` layout offsets are 0-based (`0x0000..0x1FFFF` = `$7E:0000..$7F:FFFF`). `System Bus` breakpoints fire on the CPU's actual bus address (e.g. direct-page scratch `$04` typically hits `0x000004`, while long WRAM accesses hit `0x7E0004`).

## 4. Safe edit verification loop

1. `bizhawk_mem_state` (`action: "save"`, instant in-RAM slot; use `bizhawk_save_state` only to persist across restarts) before risky writes or repro steps.
2. Observe `alttpr` `core` (and `link`/`vitals` if relevant).
3. Apply inputs via `bizhawk_play_input_sequence` (or `bizhawk_wait_for`) with `fast: true`, or mutate state via `bizhawk_write_layout`.
4. Verify with `bizhawk_observe` (add `screenshot: true` for visual checks) or `bizhawk_get_breakpoint_hits`.
5. `bizhawk_mem_state` (`action: "load"`) to roll back cleanly.
