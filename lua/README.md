# lua/

Emulator-side scripts that run **inside BizHawk** (loaded automatically by
`bizhawk_launch`, via `--lua=lua/bridge.lua`, or manually via Tools → Lua
Console → Open Script).

## Files

- **`bridge.lua`** — polls the `mcp-bizhawk` Node TCP listener once per frame
  (BizHawk's Lua has no native server sockets, only outbound
  `comm.socketServer*`). Each frame: send `READY\n` (or pending `RESULT
  <json>\n`), then receive either `NONE\n` or a JSON command to execute next
  frame. Trade-off: ~1 frame (~16ms at 60Hz) of latency per call.
- **`json.lua`** — vendored pure-Lua JSON encoder/decoder.

## Loading

- **Managed launch (recommended):** Calling `bizhawk_launch` passes the socket
  flags and loads `lua/bridge.lua` automatically.
- **Manual CLI launch:** Pass the socket flags and `--lua=lua/bridge.lua`
  directly:
  ```
  EmuHawk.exe --socket_ip=127.0.0.1 --socket_port=8766 --lua=lua/bridge.lua <rom>
  ```
- **Manual UI fallback:** If you omit `--lua`, open **Tools → Lua Console →
  Open Script** → `bridge.lua` after launching with the socket flags. Look for
  the `frame loop active` line in BizHawk's Lua console.
