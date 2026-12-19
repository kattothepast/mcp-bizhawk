# mcp-bizhawk

[![npm version](https://img.shields.io/npm/v/mcp-bizhawk.svg)](https://www.npmjs.com/package/mcp-bizhawk)
[![npm downloads](https://img.shields.io/npm/dm/mcp-bizhawk.svg)](https://www.npmjs.com/package/mcp-bizhawk)
[![CI](https://github.com/dmang-dev/mcp-bizhawk/actions/workflows/ci.yml/badge.svg)](https://github.com/dmang-dev/mcp-bizhawk/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/mcp-bizhawk.svg)](LICENSE)
[![Snyk](https://snyk.io/test/npm/mcp-bizhawk/badge.svg)](https://snyk.io/test/npm/mcp-bizhawk)
[![Socket](https://img.shields.io/badge/Socket-security-2F7BFF?logo=socket)](https://socket.dev/npm/package/mcp-bizhawk)
[![Bundlephobia](https://img.shields.io/badge/bundlephobia-size-FF6B81)](https://bundlephobia.com/package/mcp-bizhawk)
[![npmgraph](https://img.shields.io/badge/npmgraph-dependencies-2496ED)](https://npmgraph.js.org/?q=mcp-bizhawk)

An [MCP](https://modelcontextprotocol.io) server that exposes [BizHawk](https://github.com/TASEmulators/BizHawk) — the multi-system emulator the TAS community lives in — to any MCP-compatible client (Claude Desktop, Claude Code, etc.).

One bridge, **many systems**: NES, SNES, Game Boy / GBC / GBA, Sega Master System / Genesis / 32X / Saturn, N64, PlayStation 1, Atari 2600/5200/7800, Lynx, ColecoVision, Intellivision, and more — all through the same MCP tools, with per-system memory domains exposed cleanly.

<p align="center">
  <img src="docs/sm-claude-play.gif" alt="Claude driving Super Metroid through mcp-bizhawk">
</p>

<p align="center"><em>Claude (the agent) drives Samus through the opening of Ceres Station — all input batched through <code>bizhawk_play_input_sequence</code>, all motion verified by reading WRAM addresses found via live RAM-hunt. Recording is 2× speed; the actual playback runs at native 60fps emulation. See <a href="docs/RECIPES.md"><code>docs/RECIPES.md</code></a> and <a href="docs/SUPER-METROID-ADDRESSES.md"><code>docs/SUPER-METROID-ADDRESSES.md</code></a> for the workflow.</em></p>

## How it works

```
+------------------+    stdio     +------------------+   TCP :8766   +------------------+
|   MCP client     |   JSON-RPC   |    mcp-bizhawk   |  newline JSON |     BizHawk      |
| (Claude / etc.)  | ===========> |     (Node.js)    | <============ |    bridge.lua    |
+------------------+              +------------------+               +------------------+
```

The transport is **inverted** compared to most other emulator-MCP bridges: BizHawk's Lua doesn't have native server sockets, only an outbound `comm.socketServer*` client. So `mcp-bizhawk` runs the TCP **listener**, and BizHawk's Lua bridge dials in once per frame to ferry commands and replies.

Two pieces:
- **`lua/bridge.lua`** — runs *inside* BizHawk's Lua Console, polls our TCP server once per frame
- **`dist/index.js`** — the Node.js MCP server, listens on `127.0.0.1:8766` by default, exposes tools over stdio

Trade-off: this design adds **~one frame of latency** per call (≈16ms at 60Hz). Fine for interactive memory hunting, save-state experimentation, and frame-by-frame inspection. Less ideal for high-rate-of-fire scripting.

## Requirements

- [BizHawk](https://github.com/TASEmulators/BizHawk/releases) **2.6.2 or newer** (earlier builds use an older socket-server wire format)
- **Node.js 22+** (for the MCP server)

Tested on BizHawk 2.11.1 across SNES (Super Metroid). Should work on any system BizHawk supports.

## Install

### Option A — install from npm (recommended)

```bash
npm install -g mcp-bizhawk
```

### Option B — `npx` (no install)

```bash
npx -y mcp-bizhawk
```

### Option C — clone and develop

```bash
git clone https://github.com/dmang-dev/mcp-bizhawk
cd mcp-bizhawk
npm install        # also runs the build via the `prepare` hook
```

## Set up the BizHawk bridge

There are two pieces to configure: telling BizHawk where to connect, and loading the bridge script.

### 1. Point BizHawk at the MCP server

Easiest: launch BizHawk with the socket flags directly.

```bash
EmuHawk.exe --socket_ip=127.0.0.1 --socket_port=8766 <path/to/rom>
```

(Adjust port if you're overriding `BIZHAWK_PORT`.)

Alternative: configure persistently via **Settings → Customize → External Tools** in BizHawk's UI.

### 2. Load the bridge script

In BizHawk: **Tools → Lua Console → Open Script** → select `lua/bridge.lua` from this repo.

You should see in the Lua Console:
```
[mcp-bizhawk] bridge starting
[mcp-bizhawk] socket server target: 127.0.0.1:8766
[mcp-bizhawk] socket receive timeout set to 50ms
[mcp-bizhawk] frame loop active — bridge is polling once per frame
```

And in the `mcp-bizhawk` process's stderr:
```
[mcp-bizhawk] BizHawk client connected (waiting for bridge.lua to start polling)
[mcp-bizhawk] bridge.lua is polling — bridge ready
```

## Register with your MCP client

### Claude Code (CLI)

```bash
claude mcp add bizhawk --scope user mcp-bizhawk
```

Verify:
```bash
claude mcp list
# bizhawk: mcp-bizhawk - ✓ Connected
```

### Claude Desktop

Edit `claude_desktop_config.json`:

| Platform | Path |
|---|---|
| macOS    | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows  | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux    | `~/.config/Claude/claude_desktop_config.json` |

```json
{
  "mcpServers": {
    "bizhawk": {
      "command": "node",
      "args": ["C:/Users/cody/Projects/bizhawk-mcp/mcp/dist/index.js"]
    }
  }
}
```

Restart Claude Desktop (or your MCP client) after editing.

### Other MCP clients

The server speaks standard MCP over stdio. Run `node dist/index.js` (or `mcp-bizhawk` if installed globally) and connect any MCP client to its stdio.

### Persistent HTTP mode

By default, `mcp-bizhawk` runs over stdio and exits when `stdin` closes. HTTP mode keeps `mcp-bizhawk` and `EmuHawk.exe` (along with loaded symbol tables and the TCP bridge) alive across short-lived Python scripts or sequential/concurrent agent calls.

Start the server (defaults to `http://127.0.0.1:8767/mcp`; override with `--http-port` / `--http-host` or `BIZHAWK_HTTP_PORT` / `BIZHAWK_HTTP_HOST`):

```bash
npm run start:http          # equivalent to: node dist/index.js --http
```

Endpoints:
- `POST /mcp` — stateless Streamable HTTP endpoint (JSON responses)
- `GET /health` — returns `{ ok, connected, bridge_ready, launcher }`
- `GET /mcp` and `DELETE /mcp` — return `405`

Example calling `bizhawk_launch` with `reuse: true` from Python (note both `Content-Type` and `Accept` headers are required for Streamable HTTP):

```python
import json, urllib.request

req = urllib.request.Request(
    "http://127.0.0.1:8767/mcp",
    data=json.dumps({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "bizhawk_launch",
            "arguments": {
                "action": "start",
                "rom": r"C:\path\to\rom.sfc",
                "reuse": True,
                "wait_ready": True,
            },
        },
    }).encode(),
    headers={
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    },
)
with urllib.request.urlopen(req) as resp:
    print(resp.read().decode())
```

In HTTP mode, the server does **not** exit when `stdin` closes, so it can run safely in the background. Stop EmuHawk with `bizhawk_launch` (`action: "stop"`), or shut down the whole server with `Ctrl+C` (`SIGINT`/`SIGTERM` cleanly closes HTTP, stops `EmuHawk.exe`, and closes the BizHawk TCP listener).

## Agent guide: fewer turns, fewer tokens, faster runs

`mcp-bizhawk` pauses on load (`hold-while-idle`) and pays roughly one frame per bridge round-trip. Agents waste the most turns and tokens by relaunching EmuHawk, stepping one frame at a time, dumping raw RAM, or taking unnecessary screenshots. Follow this checklist:

| Goal | Prefer | Avoid |
|------|--------|-------|
| Keep EmuHawk warm across calls/scripts | `npm run start:http` + `bizhawk_launch({ action: "start", reuse: true, wait_ready: true })` | Spawning a new stdio server or restarting EmuHawk per check |
| Avoid focus-stealing & audio | Default hidden launch + `mute: true` (pass `visible: true` only to inspect an error/firmware dialog) | Passing `visible: true` for routine checks |
| Switch ROMs on the same core | `bizhawk_load_rom` (clears breakpoints/snapshots/mem-states in place) | `bizhawk_launch(stop)` + `start` |
| Skip boot, cutscenes, or long waits | `bizhawk_frame_advance` / `bizhawk_wait_for` / `bizhawk_play_input_sequence` with **`fast: true`** (auto-restores throttling), or `bizhawk_launch({ unthrottled: true })` / `bizhawk_speed({ action: "set", unthrottled: true })` | Stepping 600+ frames at 60 fps or calling `bizhawk_speed` twice around one call |
| Hold a button or play ≥10 frames | `bizhawk_play_input_sequence` (combine `observe_memory`, `stop_on_memory_change`, and `screenshot_every`) or `bizhawk_wait_for` with `hold_buttons` | Looping `bizhawk_press_buttons` + `bizhawk_frame_advance(1)` |
| Wait for a state change | `bizhawk_wait_for` (`eq`/`ne`/`gt`/`lt`/`changed`/`bit_set`/`bit_clear`, with `poll_interval` when frame-exactness isn't needed) | Polling `bizhawk_read*` in a loop |
| Read or edit known game fields | `bizhawk_observe` / `bizhawk_write_layout` (one round-trip per group; add `raw: true` if you don't need formatted labels) | Multiple `bizhawk_read8`/`16`/`32` calls |
| Read/write contiguous bytes (>4) | `bizhawk_read_range` / `bizhawk_write_range` (up to 4096 bytes/call) | Looping single-byte reads/writes |
| Find unknown RAM addresses | `bizhawk_memory_snapshot` (`save` → act → `diff` with tight `max_results`, then `delete`) or `bizhawk_memory_search` (`first` → `next`) | Dumping whole memory regions into context |
| Visual checks | Omit `screenshot` while probing memory; enable `screenshot: true` on `bizhawk_observe` or call `bizhawk_screenshot` only when pixels actually matter | Attaching screenshots on every turn |
| Rapid branching / rollback | `bizhawk_mem_state` (`save`/`load`, up to 16 RAM slots, no disk I/O) | `bizhawk_save_state` / `bizhawk_load_state` unless persisting across restarts |
| Registers, disassembly, breakpoints | Pass `names` on `bizhawk_get_registers`; load `.sym` once with `bizhawk_symbols` and pass `symbol`; filter hot breakpoints with `value`/`mask`/`op` | Dumping all registers every hit or logging unfiltered hot writes |

**Notes on speed:**
- `fast: true` calls `emu.limitframerate(false)` for the duration of that call and restores `emu.limitframerate(true)` on return or error — unless you already set `unthrottled: true` via `bizhawk_speed`. (If you launched with `unthrottled: true` / `BIZHAWK_UNTHROTTLED=1` and want it to stay unthrottled across `fast: true` calls, either omit `fast: true` or call `bizhawk_speed({ action: "set", unthrottled: true })` once so the bridge tracks it.)
- Single-call reads/writes while paused are bound by TCP round-trip, not emulation speed; `fast: true` / `unthrottled` speeds up multi-frame stepping.

## Configuration

| Env var               | Default     | Purpose                                                           |
|-----------------------|-------------|-------------------------------------------------------------------|
| `BIZHAWK_HOST`        | `127.0.0.1` | TCP host to listen on for BizHawk                                 |
| `BIZHAWK_PORT`        | `8766`      | TCP port to listen on for BizHawk                                 |
| `BIZHAWK_HTTP_PORT`   | *(unset)*   | Enable persistent stateless Streamable HTTP MCP mode on this port (`0..65535`); default is stdio when unset (use `--http` for port `8767`, or `--http-port <port>`) |
| `BIZHAWK_HTTP_HOST`   | `127.0.0.1` | Bind host for HTTP MCP mode (override via `--http-host <host>`; loopback-only by default) |
| `BIZHAWK_LAYOUTS`     | `./layouts` | Directory containing `*.json` memory layout files                 |
| `BIZHAWK_SYMBOLS`     | *(unset)*   | Optional symbol file to load on startup (auto-detects WLA-DX `.sym`, No$cash `.sym`, Mesen `.mlb`, ca65 `.dbg`, FCEUX `.nl`) |
| `BIZHAWK_EXE`         | `C:\Users\cody\Projects\bizhawk-mcp\EmuHawk.exe` | Default `EmuHawk.exe` path for `bizhawk_launch` and `npm run test:live` |
| `BIZHAWK_MUTE`        | *(unset)*   | Set to `1` or `true` to disable sound in the generated config on `bizhawk_launch` (explicit `mute` argument overrides) |
| `BIZHAWK_UNTHROTTLED` | *(unset)*   | Set to `1` or `true` to launch with `Config.Unthrottled=true` in the generated config (explicit `unthrottled` argument overrides) |
| `BIZHAWK_VISIBLE`     | *(unset)*   | Set to `1` or `true` to show the `EmuHawk.exe` window on `bizhawk_launch` (hidden by default; explicit `visible` argument overrides) |

## Fork additions (vs. upstream `dmang-dev/mcp-bizhawk` 0.2.0)

This fork preserves upstream's inverted-socket architecture and MIT license, and adds:

- **Hold-while-idle:** `lua/bridge.lua` pauses on load (`client.pause()`) and calls `emu.yield()` when paused so the game never drifts while an agent thinks. `bizhawk_frame_advance` and `bizhawk_play_input_sequence` unpause temporarily, step, and restore pause automatically (and stop early if a `pause_on_hit` breakpoint fires).
- **Inline screenshots:** `bizhawk_screenshot` accepts an optional `path` (defaulting to the OS temp directory) and returns the PNG inline as an MCP image block (1.5 MiB / `1572864`-byte cap; oversize or missing files omit the image and report the reason).
- **Scaled playback timeout:** `bizhawk_play_input_sequence` timeout scales as `max(10000, 1000 + frames * 50)` ms.
- **On-disk memory layouts:** Shipped `layouts/template.json` and `layouts/alttpr.json` (groups: `core`, `link`, `vitals`, `items`, `equipment`, `progress`), with optional `signed`, `hex`, `enum`, and `bitfield` field formatting in `bizhawk_observe`. Game knowledge stays out of the standing MCP tool list until requested.
- **Debugging & RAM hunting:** Registers, disassembly, bus-level `exec`/`read`/`write` breakpoints with optional `value`/`mask`/`op` filters and 200-entry ring buffer, Lua-side memory snapshots/diff, multi-format symbol loading/annotation (`wla`, `nocash`, `mlb`, `dbg`, `nl`), AOB byte-pattern scanning with wildcards, and conditional frame stepping (`bizhawk_wait_for`).
- **Lifecycle, playback & graphics:** Managed `EmuHawk.exe` launching with `PreferredCores` config generation (`bizhawk_launch`), fast in-memory savestates (up to 16 named slots, no disk I/O), SNES/NES PPU layer toggles, in-place ROM switching with automatic state cleanup, `.bk2` movie control (`bizhawk_movie`), and speed/frameskip control (`bizhawk_speed`).
- **On-demand agent skill:** [`docs/skills/bizhawk-alttpr/SKILL.md`](docs/skills/bizhawk-alttpr/SKILL.md) documents the low-token ALTTPR debugging workflow.

### Additional tools

| Tool | Description |
|------|-------------|
| `bizhawk_list_layouts` | List loaded layout names, `system`, and group names (plus any parse `errors`) |
| `bizhawk_observe` | Read one layout group in a single round-trip (optional `screenshot: true`, `raw: true` to bypass formatting); supports optional `signed`, `hex`, `enum`, and `bitfield` field formatting |
| `bizhawk_write_layout` | Write one or more named fields in a layout group in a single round-trip |
| `bizhawk_get_registers` | Read CPU registers/flags (optional `names` filter) plus executed cycle count |
| `bizhawk_set_register` | Write an integer value to a named CPU register or flag |
| `bizhawk_disassemble` | Disassemble 1–64 instructions from `address` or loaded `symbol` |
| `bizhawk_set_breakpoint` | `add` / `remove` bus `exec`/`read`/`write` breakpoints (`symbol`, `value`/`mask`/`op`, `once`, `pause_on_hit`) |
| `bizhawk_list_breakpoints` | List active breakpoints and `event.availableScopes()` |
| `bizhawk_get_breakpoint_hits` | Read/drain recorded hit snapshots (`limit` 1–200, `clear` default `true`, symbol-annotated) |
| `bizhawk_memory_snapshot` | `save` / `diff` / `list` / `delete` in-memory Lua RAM snapshots (`changed`/`increased`/`decreased`/`unchanged`) |
| `bizhawk_symbols` | `load` / `clear` / `status` / `lookup` labels; auto-detected or explicit `format`: `wla` (WLA-DX `.sym`), `nocash` (Asar `--symbols=nocash` `.sym`), `mlb` (Mesen `.mlb`), `dbg` (ca65 `.dbg`), `nl` (FCEUX `.nl`) |
| `bizhawk_mem_state` | Fast in-memory savestates (`save` / `load` / `list` / `delete`, up to 16 named states, cleared on ROM load or script exit) |
| `bizhawk_layers` | Get/toggle SNES (`bg1`–`bg4`, `obj1`–`obj4`) or NES (`background`, `sprites`) layers (returns a `warning` if requested layers do not change) |
| `bizhawk_load_rom` | Load a ROM into the running BizHawk instance (clears breakpoints, snapshots, and in-memory savestates; preserves paused state) |
| `bizhawk_close_rom` | Close the currently loaded ROM (`client.closerom()`) and clear active breakpoints, snapshots, in-memory savestates, and cached system ID |
| `bizhawk_launch` | Start, stop, restart, or inspect a managed `EmuHawk.exe` process (main window hidden at startup by default; pass `visible: true` or set `BIZHAWK_VISIBLE=1` to show it). Supports automatic full-config generation for `PreferredCores` overrides (`cores`), `mute`, and `unthrottled`, optional `movie` (`--movie=`), optional `reuse: true` (for `action: "start"`, reuses an already-running instance with the same ROM instead of failing; returns `reused: true`), optional `wait_ready: true` + `timeout_ms` polling, and optional `exe` override (defaults to `BIZHAWK_EXE` or `C:\Users\cody\Projects\bizhawk-mcp\EmuHawk.exe`). Note: hiding is startup-only (a brief ~5s pass on `MainWindowHandle`); owned error/firmware dialogs hide with the main window (use `visible: true` to inspect them), and if EmuHawk re-shows its main window later it stays visible. |
| `bizhawk_movie` | Inspect or control `.bk2` movies (`status`, `play`, `stop`, `save`, `set_readonly`, `get_input`) |
| `bizhawk_speed` | Query (`isturbo`, `approx_framerate`, plus last-set `percent`, `frameskip`, `unthrottled`) or set emulation speed (`percent` 1–6400 via `client.speedmode`), `frameskip` (0–60 via `client.frameskip`), and/or `unthrottled` (boolean via `emu.limitframerate`) |
| `bizhawk_scan_pattern` | AOB byte-pattern scan with full-byte (`??` / `?`) and nibble (`?F` / `A?`) wildcards; optional symbol annotation when symbols are loaded |
| `bizhawk_wait_for` | Step frames up to `max_frames` (optionally holding buttons, `fast: true` to unthrottle temporarily) until a raw address or `layout`/`group`/`field` satisfies `eq`, `ne`, `gt`, `lt`, `gte`, `lte`, `changed`, `bit_set`, or `bit_clear` (or a `pause_on_hit` breakpoint pauses execution) |

### Layout field formatting (`bizhawk_observe`)

Layout fields may declare optional formatting properties:

- `signed` (boolean) — interpret the raw bytes as signed two's complement
- `hex` (boolean) — include hexadecimal formatting
- `enum` (`{ "value": "Label" }`) — map numeric values to display labels
- `bitfield` (`{ "bitIndex": "FlagName" }`) — decode set bits into named flags (cannot be combined with `signed: true`)

Fields without these options still return plain unsigned numbers.

### BizHawk 2.11 SNES core note

BizHawk 2.11 defaults SNES to **`Snes9x`**, which does **not** expose registers, disassembly, or memory callbacks. For debugging tools (`bizhawk_get_registers`, `bizhawk_disassemble`, `bizhawk_set_breakpoint`), switch **Config → Preferred Cores → SNES → `BSNESv115+`** before loading a ROM. When `debug_supported` is `false`, `bizhawk_get_info` appends a core hint (`SNES` → `BSNESv115+`, `NES` → `NesHawk`).

For `bizhawk_layers` on SNES in BizHawk 2.11, only the **`BSNES`** (v087) core implements `snes.setlayer_*`; **`BSNESv115+`** and **`Snes9x`** silently ignore it (the tool returns a `warning` when requested layers do not change).

Additional BizHawk 2.11 Lua API limitations:

- **`bizhawk_movie`:** BizHawk 2.11 Lua does not expose `movie.record()`. Initiate recording via CLI (`--movie=` in `bizhawk_launch`), the BizHawk UI, or `set_readonly(false)` on a loaded movie.
- **`bizhawk_speed`:** BizHawk 2.11 does not expose `client.unthrottle` or `console.getlog`, so `unthrottled` uses `emu.limitframerate(false)` / `true` instead.

*(Note: BizHawk Lua callbacks capture exact `addr`, `val`, and `registers` at the hit instant, while `pause_on_hit` pauses at the **end of the current frame**.)*

## Tools

| Tool | Description |
|------|-------------|
| `bizhawk_ping` | Verify bridge connectivity (returns `pong`) |
| `bizhawk_get_info` | ROM name, ROM hash, `bizhawk_version` (when available), framecount, memory domains, capabilities, plus a core hint when `debug_supported` is `false` (`SNES` → `BSNESv115+`, `NES` → `NesHawk`) |
| `bizhawk_list_memory_domains` | List available memory domains for the loaded core |
| `bizhawk_read8` / `bizhawk_read16` / `bizhawk_read32` | Read u8 / u16-LE / u32-LE from memory |
| `bizhawk_write8` / `bizhawk_write16` / `bizhawk_write32` | Write to memory |
| `bizhawk_read_range` | Read up to 4096 bytes as a byte array |
| `bizhawk_write_range` | Write up to 4096 bytes from a byte array |
| `bizhawk_press_buttons` | Set joypad state for one player; keys are button names, values booleans |
| `bizhawk_frame_advance` | Step the emulator by N frames (optional `fast: true` to unthrottle temporarily) |
| `bizhawk_pause` / `bizhawk_unpause` | Pause / resume emulation |
| `bizhawk_reset` | Reset the loaded core |
| `bizhawk_screenshot` | Save a PNG of the current display to a path |
| `bizhawk_save_state` / `bizhawk_load_state` | Save / load emulator state to a file path |

All memory r/w tools take an optional `domain` parameter — if omitted, the active "current" memory domain is used. Use `bizhawk_list_memory_domains` to discover the names available on the loaded core.

See [`docs/RECIPES.md`](docs/RECIPES.md) for end-to-end examples (RAM hunting on SNES/NES/N64, frame-precise input, snapshot-experiment-restore, cross-system regression testing) and [`CHANGELOG.md`](CHANGELOG.md) for release history.

### Memory domains by system (cheat sheet)

Names come straight from BizHawk's core implementation. Use `bizhawk_list_memory_domains` to see the exact set for the loaded ROM.

| System  | Main RAM domain | Other common domains              |
|---------|-----------------|-----------------------------------|
| NES     | `RAM`           | `PPU`, `OAM`, `PRG ROM`, `CHR`    |
| SNES    | `WRAM`          | `VRAM`, `CARTROM`, `CARTRAM`      |
| GB/GBC  | `WRAM`          | `VRAM`, `HRAM`, `OAM`, `ROM`      |
| GBA     | `EWRAM`, `IWRAM`| `VRAM`, `PALRAM`, `OAM`, `ROM`    |
| Genesis | `68K RAM`       | `VRAM`, `Z80 RAM`, `CARTRAM`      |
| N64     | `RDRAM`         | `SP DMEM`, `SP IMEM`, `PI Reg`    |
| PSX     | `MainRAM`       | `VRAM`, `Scratchpad`, `BIOS`      |

### Buttons by system

BizHawk's `joypad.set` takes a `{ButtonName=true, ...}` table where button names depend on the core. Common ones:

| System  | Names                                                              |
|---------|---------------------------------------------------------------------|
| NES     | `A`, `B`, `Up`, `Down`, `Left`, `Right`, `Start`, `Select`         |
| SNES    | `A`, `B`, `X`, `Y`, `L`, `R`, `Up`, `Down`, `Left`, `Right`, `Start`, `Select` |
| GB/GBC  | `A`, `B`, `Up`, `Down`, `Left`, `Right`, `Start`, `Select`         |
| GBA     | `A`, `B`, `L`, `R`, `Up`, `Down`, `Left`, `Right`, `Start`, `Select` |
| N64     | `A`, `B`, `Z`, `L`, `R`, `Start`, `Up`, `Down`, `Left`, `Right`, `C-Up`, `C-Down`, `C-Left`, `C-Right` |
| Genesis | `A`, `B`, `C`, `X`, `Y`, `Z`, `Up`, `Down`, `Left`, `Right`, `Start`, `Mode` |

If you're unsure, run a probe: `bizhawk_press_buttons {"A": true}` and watch the active core's input display in BizHawk.

## Troubleshooting

| Symptom | Cause / Fix |
|---|---|
| MCP tool calls hang for 10 seconds, then time out with "is the bridge.lua script still polling?" | bridge.lua isn't loaded. In BizHawk: **Tools → Lua Console → Open Script → bridge.lua**. Check the console for `frame loop active`. |
| BizHawk connects to the server but tool calls still time out | You're on BizHawk older than 2.6.2 — the socket wire format changed then. Upgrade BizHawk. |
| `[mcp-bizhawk] FATAL: comm.socketServer* not available` in the Lua Console | BizHawk wasn't launched with `--socket_ip` / `--socket_port` flags, and no socket server is configured in **Settings → Customize → External Tools**. |
| Tools missing in Claude after install | Restart your MCP client; Claude only enumerates servers on startup. |
| Memory reads return zeros for the first few seconds after boot | The emulator hasn't initialized RAM yet. Either advance some frames (`bizhawk_frame_advance`) or check `bizhawk_get_info` to confirm framecount > 0 before relying on game state. |
| `unknown memory domain: <name>` | The domain name didn't match anything for the loaded core. Call `bizhawk_list_memory_domains` to see the actual list — names are case-sensitive. |
| `client.screenshot not available` or `savestate.* not available` | Some BizHawk cores expose a slightly different surface. Check `bizhawk_get_info` — the `capabilities` map shows which optional functions are present on your current build/core combo. |

## Development

```bash
npm install
npm run build      # compile TypeScript to dist/
npm test           # run Node unit tests (no ROM or EmuHawk required)
npm run test:live  # gated live smoke test against EmuHawk (skips when BIZHAWK_TEST_ROM is unset)
npm run dev        # tsc --watch — autobuilds on src/ changes
```

`npm run test:live` runs `scripts/live-smoke.mjs`, launching EmuHawk via `bizhawk_launch` (`wait_ready: true`) with `lua/bridge.lua` and exercising `bizhawk_get_info`, `bizhawk_observe` (formatted vs `raw: true`), `bizhawk_mem_state`, `bizhawk_layers`, `bizhawk_scan_pattern`, `bizhawk_wait_for` (immediate, timeout + `hold_buttons`, `changed`, and `breakpoint` early exit), `bizhawk_speed`, `bizhawk_movie` (plus optional `.bk2` playback), and `bizhawk_close_rom` + `bizhawk_load_rom` from the no-ROM state. When `BIZHAWK_TEST_NES_ROM` is set, it also verifies `NesHawk` `debug_supported: true` and NES `bizhawk_layers` (`background`/`sprites`). It skips cleanly with exit code `0` when `BIZHAWK_TEST_ROM` is unset or `BIZHAWK_EXE` is missing.

| Env var | Default | Purpose |
|---------|---------|---------|
| `BIZHAWK_TEST_ROM` | *(unset)* | Required ROM path to run the live smoke test; skips cleanly when unset |
| `BIZHAWK_EXE` | `C:\Users\cody\Projects\bizhawk-mcp\EmuHawk.exe` | Path to `EmuHawk.exe` |
| `BIZHAWK_TEST_ROM_2` | *(unset)* | Optional second ROM path to exercise `bizhawk_load_rom` |
| `BIZHAWK_TEST_NES_ROM` | *(unset)* | Optional NES ROM path to verify `NesHawk` `debug_supported: true` and NES `bizhawk_layers` (`background`/`sprites`) |
| `BIZHAWK_TEST_MOVIE` | *(unset)* | Optional `.bk2` movie path to verify `bizhawk_movie` `play`/`get_input`/`set_readonly`/`stop` |
| `BIZHAWK_SNES_CORE` | `BSNES` | SNES preferred core written to the temporary config |

```powershell
$env:BIZHAWK_TEST_ROM = "C:\path\to\rom.sfc"
npm run test:live
```

Set `DEBUG=1` to dump every RX/TX line.

## Debugging with the MCP Inspector

Browse and call this server's tools interactively with the [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```bash
npm run inspector
```

Build first if you've edited `src/` since your last `npm install` (`npm run build`, or keep `npm run dev` running). Override the listener with `BIZHAWK_HOST` / `BIZHAWK_PORT` (default `127.0.0.1:8766`). `tools/list` works even without BizHawk connected; *calling* a tool needs EmuHawk running with the socket flags and `lua/bridge.lua` loaded.

## License

[MIT](LICENSE)
