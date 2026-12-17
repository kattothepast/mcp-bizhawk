# Milestone 5: Fast Rollback, Lifecycle & Graphics Debugging

## Goal

Add fast in-memory savestates (`bizhawk_mem_state`), SNES/NES layer toggles (`bizhawk_layers`), ROM loading (`bizhawk_load_rom`), and an actionable debug-core hint in `bizhawk_get_info`.

## 1. In-memory savestates (`bizhawk_mem_state`)

- Lua wraps `memorysavestate.savecorestate()`, `loadcorestate(id)`, `removestate(id)`, and `clearstatesfrommemory()`.
- Maps friendly names (`mem_states[name] = { name, id, frame }`) to BizHawk GUIDs. Max `16` retained; saving an existing name removes its previous GUID first. Cleared on `event.onexit`.
- Lua commands: `mem_state_save`, `mem_state_load`, `mem_state_list`, `mem_state_delete`.
- MCP tool `bizhawk_mem_state`: `action: "save" | "load" | "list" | "delete"`, optional `name`, optional `all` (for `delete`).

## 2. SNES/NES layer toggles (`bizhawk_layers`)

- Supports `SNES` (`bg1`–`bg4`, `obj1`–`obj4` via `snes.get/setlayer_bg_1..4` and `obj_1..4`) and `NES` (`background`, `sprites` via `nes.get/setdispbackground` and `get/setdispsprites`).
- Other systems or missing libraries return an error listing supported systems (`SNES`, `NES`).
- Lua commands: `layers_get`, `layers_set`. `layers_set` validates all requested layer keys and boolean values before applying.
- MCP tool `bizhawk_layers`: `action: "get" | "set"`, `layers` (`{ [name]: boolean }` for `set`).

## 3. ROM loading & debug-core hint (`bizhawk_load_rom`, `bizhawk_get_info`)

- `bizhawk_load_rom`: validates `path` exists locally before RPC. In Lua, clears active breakpoints, snapshots, and in-memory savestates, calls `client.openrom(path)`, and re-applies `do_pause()` if the core was paused. On Node, clears cached `systemId` (`setSystemId(null)`). Returns `{ system_id, rom_name, framecount, paused }`.
- `cmd_get_info`: includes `debug_supported` (boolean: `true` if `emu.getregisters()` has at least one key or `event.availableScopes()` has at least one entry). When `false`, `bizhawk_get_info` appends a one-line hint (`SNES` → `BSNESv115+`, `NES` → `NesHawk`).

## 4. Testing

- `mcp/tests/lifecycle-and-gfx.test.mjs`: unit tests for all 3 new tools and the `bizhawk_get_info` debug-core hint.
- Live EmuHawk 2.11 (`BSNESv115+` + ALTTPR ROMs): `mem_state` save/advance/load/list/delete, `layers` get/set/restore, `load_rom` switching to a second `.sfc` ROM, and `debug_supported` on `BSNESv115+` vs `Snes9x`.
