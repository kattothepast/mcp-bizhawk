---
name: bizhawk-alttpr
description: Use when testing, verifying, or debugging A Link to the Past / ALTTPR (or SNES/NES) ROM edits through the mcp-bizhawk MCP server. Keeps context usage low via layouts, memory snapshot diffs, and WLA-DX .sym labels.
---

# Debugging ALTTPR with `mcp-bizhawk`

## 1. Launch & core setup

- BizHawk 2.11 defaults SNES to `Snes9x`, which does **not** expose registers, disassembly, or bus breakpoints.
- For debugging (registers, disassembly, breakpoints), set **Config → Preferred Cores → SNES → `BSNESv115+`** before loading the ROM.
- Launch EmuHawk with:
  ```powershell
  EmuHawk.exe --socket_ip=127.0.0.1 --socket_port=8766 --lua=<path-to-mcp>\lua\bridge.lua <rom.sfc>
  ```
- The bridge **pauses on load** (`hold-while-idle`) and yields between polls so the game never drifts while you think. `bizhawk_frame_advance` and `bizhawk_play_input_sequence` unpause temporarily, step, and restore pause automatically.

## 2. Keep token usage low

1. **Read named groups, not raw RAM dumps:** Call `bizhawk_list_layouts` once if needed, then `bizhawk_observe` on a single group of `alttpr` (`core`, `link`, `vitals`, `items`, `equipment`, `progress`). Only set `screenshot: true` when visual verification actually helps.
2. **Write via layouts:** Use `bizhawk_write_layout` (e.g. set `rupees` and `rupees_target`, grant `hookshot`, top off `hp`/`magic`) instead of computing raw WRAM offsets.
3. **Hunt unknown addresses with snapshots:** Instead of calling `bizhawk_read_range` repeatedly, call `bizhawk_memory_snapshot` (`save`) → trigger the behavior → `bizhawk_memory_snapshot` (`diff` with `mode: "changed" | "increased" | "decreased"` and a tight `max_results`). Delete snapshots when done.
4. **Filter registers & breakpoints:** Pass `names: ["A", "X", "Y", "PC"]` to `bizhawk_get_registers` once you know the core's register names. On hot addresses, pass `value`, `mask`, and `op` to `bizhawk_set_breakpoint` so Lua drops non-matching hits before allocating or pausing.

## 3. Symbols & breakpoints

- If your build outputs a WLA-DX / Asar `.sym` file, load it once with `bizhawk_symbols` (`action: "load"`, `path`) or pass `BIZHAWK_SYMBOLS`.
- After loading, pass `symbol` instead of `address` to `bizhawk_disassemble` and `bizhawk_set_breakpoint`, and use `bizhawk_symbols` (`lookup`) to search labels without reading the whole file into context.
- **Pause timing:** Breakpoint callbacks capture exact `addr`, `val`, `registers`, `frame`, and `cycle` at the **hit instant**, while `pause_on_hit: true` pauses at the **end of the current frame**. `bizhawk_frame_advance` and `bizhawk_play_input_sequence` stop early on the frame a `pause_on_hit` breakpoint triggers.
- **SNES bus addressing:** `WRAM` layout offsets are 0-based (`0x0000..0x1FFFF` = `$7E:0000..$7F:FFFF`). `System Bus` breakpoints fire on the CPU's actual bus address (e.g. direct-page scratch `$04` typically hits `0x000004`, while long WRAM accesses hit `0x7E0004`).

## 4. Safe edit verification loop

1. `bizhawk_save_state` before risky writes or repro steps.
2. Observe `alttpr` `core` (and `link`/`vitals` if relevant).
3. Apply inputs via `bizhawk_play_input_sequence` or mutate state via `bizhawk_write_layout`.
4. Verify with `bizhawk_observe` (add `screenshot: true` for visual checks) or `bizhawk_get_breakpoint_hits`.
5. `bizhawk_load_state` to roll back cleanly.
