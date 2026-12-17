# BizHawk MCP design

## Goal

An agent can drive the BizHawk 2.11 install in the parent folder: read and write memory, press buttons, step frames, save and load states, and see a screenshot. Game knowledge lives in JSON layout files, not in the tool list. The motivating use is verifying SNES and NES edits (including ALTTPR) while GB, GBC, GBA, and Genesis keep the same generic tools.

## Source and home

Fork [dmang-dev/mcp-bizhawk](https://github.com/dmang-dev/mcp-bizhawk) at package version `0.2.0` (commit `b4c554bb3728cb7506cbbea1b32471e8d2d03131` on `main`) into `mcp/`. Keep the MIT license and upstream attribution.

`mcp/` is its own git repo. The parent folder is the BizHawk install (`EmuHawk.exe`, firmware, gamedb) and stays untracked. Load `mcp/lua/bridge.lua` from that path. Do not copy it into the install's `Lua` folder.

Stay on `@modelcontextprotocol/sdk` v1, Node `>=22`, and TypeScript, matching the fork. Transport stays stdio for the agent and TCP for BizHawk.

## Architecture

BizHawk Lua only dials out. The Node process listens on `127.0.0.1:8766` (`BIZHAWK_HOST`, `BIZHAWK_PORT`). `EmuHawk.exe --socket_ip=127.0.0.1 --socket_port=8766` opens the socket. The bridge script polls it.

Wire format is unchanged. Lua sends `READY` or `RESULT <json>`. Node replies `NONE` or one command, each framed as `{byteLength} {payload}\n` (BizHawk 2.6.2 and later, including this 2.11 install). Nagle stays off. One command is in flight at a time. A second BizHawk connection is refused.

On script load the bridge calls `client.pause()` and polls. `comm.socketServerSetTimeout` stays at 50ms so an idle poll waits on the socket. After each poll, if `client.ispaused()` is true the script calls `emu.yield()`. If it is false the script calls `emu.frameadvance()`. Unpausing in the BizHawk window is followed on the next poll. `bizhawk_pause` and `bizhawk_unpause` remain the agent's hold switch.

`bizhawk_frame_advance` and `bizhawk_play_input_sequence` advance frames inside the command, then the loop returns to the pause state from `client.ispaused()`.

## Components

**Bridge** (`mcp/lua/bridge.lua`). Existing commands stay. New method `read_fields`:

- Params: `fields` is an array of `{ domain, address, width }`. Optional `screenshot_path`.
- Width `u8` calls `memory.read_u8`. `u16le` / `u16be` / `u32le` / `u32be` call `memory.read_u16_le`, `memory.read_u16_be`, `memory.read_u32_le`, `memory.read_u32_be`.
- An address at or past `memory.getmemorydomainsize(domain)` is an error. An unknown domain is an error.
- Screenshot uses `client.screenshot(screenshot_path)`. A screenshot failure sets `screenshot_error` and still returns `values`.
- Result: `{ values: number[], screenshot_error?: string }` in request order.

**Session** (`mcp/src/bizhawk.ts`). Same queue. Default timeout stays 10000ms. For `play_input_sequence`, timeout is `max(10000, 1000 + frameCount * 50)` milliseconds.

**Layouts** (`mcp/src/layouts.ts`, `mcp/layouts/`). Directory defaults to `layouts` beside the package, override with `BIZHAWK_LAYOUTS`. Each `*.json` file:

- `name` (string), `description` (string), optional `system` (string), `groups` (object).
- Each group has `description` and `fields`.
- Each field has `name`, `domain`, `address` (non-negative integer), `width` (`u8`, `u16le`, `u16be`, `u32le`, `u32be`).

`system`, when set, must equal `emu.getsystemid()`. IDs used by this install include `NES`, `SNES`, `GB`, `GBC`, `GBA`, and `GEN` (Genesis). Comparison is exact. A missing `system` is allowed on any core.

Shipped file `mcp/layouts/template.json` is a schema sample, not a game map: name `template`, no `system`, group `demo`, one field `first_byte` at `WRAM` address `0` width `u8`. Its description says it only confirms the pipe on a core that has a `WRAM` domain.

**Tools** (`mcp/src/tools.ts`). Every existing tool stays, including `play_input_sequence` with `screenshot_every`, `observe_memory`, and `stop_on_memory_change`.

- `bizhawk_list_layouts` returns `{ layouts: [{ name, system, groups }], errors: [{ file, message }] }`. `groups` is the group names only. A bad file is an entry in `errors`. Other files still load. The process still starts.
- `bizhawk_observe` params: `layout`, `group`, `screenshot` (boolean, default false). It checks the layout locally, sends one `read_fields`, and returns `{ fields: { [name]: number } }`. Addresses are not included. `screenshot: true` adds one MCP image block from that PNG.
- `bizhawk_screenshot` keeps its path argument. The path is optional and defaults to a file under the OS temp directory. The tool also returns that PNG as one image block.

**Images.** Node reads the PNG and base64-encodes it. One image per call. Files larger than 1572864 bytes are not inlined. The tool result still includes the path and the reason.

## Errors

These are thrown before a `read_fields` socket call, and name what to do next:

- Unknown layout: name the layout files that did load.
- Unknown group: name the groups on that layout.
- `system` does not equal `emu.getsystemid()`: include both strings. Read nothing (checked using the active system ID before issuing `read_fields`).
- Invalid width or a bad address in the file: that file is an `errors` entry from `list_layouts`, and `observe` refuses it.

These come back from Lua as the tool error:

- Unknown domain, including the current domain list when Lua can read it.
- Address past the domain size, including the size.

Screenshot file missing or over the cap: `fields` still return, the image is omitted, and a short reason is included. Bridge disconnect and the existing "still polling?" timeout stay as they are.

## Testing

Node tests use `node:test`. No ROM and no EmuHawk.

- Fake TCP client speaks `READY` / `RESULT` and checks length framing, a single in-flight command, and the `play_input_sequence` timeout formula.
- `observe` on a fixture layout sends one `read_fields` whose domains, addresses, and widths match the group, in order.
- A bad JSON file does not drop a valid sibling. Unknown group errors list real groups. A system mismatch errors before `call`.
- A missing PNG and a PNG over 1572864 bytes still return field values and omit the image.

Hand check on this EmuHawk 2.11 with a NES or SNES ROM you already have:

- Idle frame count stays put.
- `bizhawk_frame_advance` of 60 adds 60, then the count holds.
- `bizhawk_screenshot` returns an image.
- A one-field layout matches `bizhawk_read8` or `bizhawk_read16` on the same domain and address.
- Pausing and unpausing in the window matches the bridge.
- `template` group `demo` on a core without `WRAM` returns an unknown-domain error.

## Next milestone

Earmarked for the next milestone (not in this build):

- Registers, breakpoints, and disassembly.

## Out of scope

An ALTTPR address map or item database. A code-plugin loader. A Cursor skill. An MCP SDK v2 migration. Movies, forms, drawing, and TAStudio. Bundled ROMs.

## Success

With the bridge loaded, an agent can list layouts, observe one group, and optionally see one native-resolution screenshot, while an idle core does not advance frames. Existing memory, input, savestate, and play-sequence tools still behave as they do in upstream 0.2.0.
