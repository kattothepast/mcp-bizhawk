# Milestone 4: ALTTPR Edit-Verification Workflow & Docs

## Goal

Add `bizhawk_write_layout` (for mutating named fields through layout files), ship a starter `layouts/alttpr.json` covering vanilla-stable ALTTP/ALTTPR WRAM/SRAM fields, add an on-demand agent skill in `docs/skills/bizhawk-alttpr/SKILL.md`, and update `README.md` with the fork's full feature set and setup guide.

## 1. `bizhawk_write_layout` (`mcp/lua/bridge.lua`, `mcp/src/tools.ts`)

- Lua `CAPS`: add `memory_write_u16_be` and `memory_write_u32_be`.
- Lua `write_fields(p)`:
  - Params: `writes` (array of `{ domain, address, width, value }`).
  - Supports `u8` (`0..0xFF`), `u16le` / `u16be` (`0..0xFFFF`), `u32le` / `u32be` (`0..0xFFFFFFFF`).
  - Validates domain existence (via `in_domain`, listing available domains on error), non-negative integer address, `address + wsize <= memory.getmemorydomainsize(domain)`, and integer range for `value`.
  - Returns `{ written: number }`.
- MCP tool `bizhawk_write_layout`:
  - Params: `layout` (string), `group` (string), `values` (`{ [fieldName]: integer }`).
  - Validates layout, group, every field name in `values` (listing available fields on mismatch), non-negative integer range for each field's width, and `system` against `emu.getsystemid()` before sending `write_fields`.
  - Sends one `write_fields` call and returns `{ written: { [fieldName]: value } }` (no addresses echoed).

## 2. Starter `mcp/layouts/alttpr.json`

- `"system": "SNES"`, all addresses 0-based `WRAM` offsets (`$7E:0000` → `0x0000`, `$7E:F340` → `0xF340`).
- Groups: `core`, `link`, `vitals`, `items`, `equipment`, `progress`.
- Explicitly notes that these are vanilla-stable offsets; customizer/door-randomizer extensions can be added by editing the file or pointing `BIZHAWK_LAYOUTS` at a custom directory.

## 3. Agent skill (`mcp/docs/skills/bizhawk-alttpr/SKILL.md`)

- Kept in the repository only (loaded on demand, zero standing context cost).
- Documents EmuHawk launch flags, `BSNESv115+` for SNES debugging, layout observation/writing, snapshot diffing, `.sym` symbol loading, and frame-end pause semantics for breakpoints.

## 4. `mcp/README.md`

- Preserves upstream attribution (`dmang-dev/mcp-bizhawk`) and MIT license.
- Documents hold-while-idle, inline screenshots (1.5 MiB cap), all Milestone 1–4 tools, environment variables (`BIZHAWK_HOST`, `BIZHAWK_PORT`, `BIZHAWK_LAYOUTS`, `BIZHAWK_SYMBOLS`), the `BSNESv115+` core note, local MCP client configuration, and `npm test`.
