-- bridge.lua: BizHawk-side polling client for mcp-bizhawk
--
-- Architecture (inverted from mcp-mgba):
--
--   mcp-bizhawk (Node.js, runs the TCP server)
--          ▲
--          │  TCP — newline-delimited JSON
--          │
--   bridge.lua (BizHawk Lua, polls every frame)
--
-- Each frame, this script does ONE round-trip with the external server:
--   1. Lua sends "READY\n"  (or "RESULT <json>\n" if there's a pending result)
--   2. Server responds with EITHER "NONE\n" OR a JSON command "{id,method,params}\n"
--   3. If a command came back, execute it locally and stash the result so
--      the next frame's send carries it back.
--
-- Wire format: newline-delimited UTF-8.
--   - Lua → server: "READY\n" | "RESULT <json>\n"
--   - Server → Lua: "NONE\n"  | "<json command>\n"
--
-- Setup in BizHawk:
--   1. Tools → External Tool → Lua Console
--   2. Settings → Customize → External Tools → "Custom Tools" — set socket
--      server IP/port to 127.0.0.1:8766 (or however you launched mcp-bizhawk)
--      OR launch BizHawk with --socket_ip=127.0.0.1 --socket_port=8766
--   3. Tools → Lua Console → Open this script
--
-- Verify with `mcp-bizhawk` startup log: should print "BizHawk client connected".

local json = require("json")

-- Pending result from last frame's command. Sent back at the start of the
-- next frame's round-trip (instead of a bare "READY").
local pending_result = nil
local bp_paused_during_step = false
local speed_state = {
    percent = nil,
    frameskip = nil,
    unthrottled = nil,
}

-- ── Capability detection ────────────────────────────────────────────────────
-- BizHawk's Lua API is largely stable but a few of the higher-level helpers
-- vary by build. Probe at startup so we can return clean errors instead of
-- "attempt to call a nil value" if something's missing.
--
-- IMPORTANT: BizHawk exposes .NET methods to Lua as USERDATA with __call
-- metamethods, not as plain Lua functions. Accept either.
local function has(t, name)
    if not t then return false end
    local v = rawget(t, name)
    if v == nil then v = t[name] end  -- fallback for proxy tables
    if v == nil then return false end
    local tv = type(v)
    return tv == "function" or tv == "userdata"
end

local CAPS = {
    -- emu
    framecount     = emu and has(emu, "framecount"),
    frameadvance   = emu and has(emu, "frameadvance"),
    yield          = emu and has(emu, "yield"),
    getsystemid    = emu and has(emu, "getsystemid"),
    limitframerate = emu and has(emu, "limitframerate"),
    -- client (BizHawk 2.11 exposes pause/unpause/ispaused on client, not emu)
    pause        = (client and has(client, "pause")) or (emu and has(emu, "pause")),
    unpause      = (client and has(client, "unpause")) or (emu and has(emu, "unpause")),
    ispaused     = client and has(client, "ispaused"),
    reboot_core  = client and has(client, "reboot_core"),
    openrom      = client and has(client, "openrom"),
    closerom     = client and has(client, "closerom"),
    screenshot   = client and has(client, "screenshot"),
    speedmode            = client and has(client, "speedmode"),
    frameskip            = client and has(client, "frameskip"),
    isturbo              = client and has(client, "isturbo"),
    get_approx_framerate = client and has(client, "get_approx_framerate"),
    getversion           = client and has(client, "getversion"),
    -- savestate
    savestate_save = savestate and has(savestate, "save"),
    savestate_load = savestate and has(savestate, "load"),
    -- memorysavestate (in-memory core states)
    memstate_save  = memorysavestate and has(memorysavestate, "savecorestate"),
    memstate_load  = memorysavestate and has(memorysavestate, "loadcorestate"),
    memstate_del   = memorysavestate and has(memorysavestate, "removestate"),
    memstate_clear = memorysavestate and has(memorysavestate, "clearstatesfrommemory"),
    -- joypad
    joypad_set = joypad and has(joypad, "set"),
    joypad_get = joypad and has(joypad, "get"),
    -- memory
    memory_read_u8     = memory and has(memory, "read_u8"),
    memory_read_u16_le = memory and has(memory, "read_u16_le"),
    memory_read_u16_be = memory and has(memory, "read_u16_be"),
    memory_read_u32_le = memory and has(memory, "read_u32_le"),
    memory_read_u32_be = memory and has(memory, "read_u32_be"),
    memory_write_u8    = memory and has(memory, "write_u8"),
    memory_write_u16_le = memory and has(memory, "write_u16_le"),
    memory_write_u16_be = memory and has(memory, "write_u16_be"),
    memory_write_u32_le = memory and has(memory, "write_u32_le"),
    memory_write_u32_be = memory and has(memory, "write_u32_be"),
    memory_get_memorydomain_list   = memory and has(memory, "getmemorydomainlist"),
    memory_get_current_memorydomain = memory and has(memory, "getcurrentmemorydomain"),
    memory_use_memory_domain       = memory and has(memory, "usememorydomain"),
    memory_get_memorydomainsize    = memory and has(memory, "getmemorydomainsize"),
    -- bulk readers (vary by build) — used to make memory search fast; we fall
    -- back to a read_u8 loop when neither is present.
    memory_read_bytes_as_array     = memory and has(memory, "read_bytes_as_array"),
    memory_readbyterange           = memory and has(memory, "readbyterange"),
    -- mainmemory (subset of memory, scoped to system main RAM)
    mainmemory_read_u8 = mainmemory and has(mainmemory, "read_u8"),
    -- gameinfo
    gameinfo_getromname = gameinfo and has(gameinfo, "getromname"),
    gameinfo_getromhash = gameinfo and has(gameinfo, "getromhash"),
    -- debug (registers, disassembly, bus breakpoints)
    getregisters        = emu and has(emu, "getregisters"),
    getregister         = emu and has(emu, "getregister"),
    setregister         = emu and has(emu, "setregister"),
    totalexecutedcycles = emu and has(emu, "totalexecutedcycles"),
    disassemble         = emu and has(emu, "disassemble"),
    available_scopes    = event and has(event, "availableScopes"),
    on_bus_exec         = event and (has(event, "on_bus_exec") or has(event, "onmemoryexecute")),
    on_bus_read         = event and (has(event, "on_bus_read") or has(event, "onmemoryread")),
    on_bus_write        = event and (has(event, "on_bus_write") or has(event, "onmemorywrite")),
    unregisterbyid      = event and has(event, "unregisterbyid"),
    onexit              = event and has(event, "onexit"),
    -- movie
    movie_isloaded      = movie and has(movie, "isloaded"),
    movie_filename      = movie and has(movie, "filename"),
    movie_mode          = movie and has(movie, "mode"),
    movie_length        = movie and has(movie, "length"),
    movie_rerecords     = movie and has(movie, "getrerecordcount"),
    movie_fps           = movie and has(movie, "getfps"),
    movie_getreadonly   = movie and has(movie, "getreadonly"),
    movie_setreadonly   = movie and has(movie, "setreadonly"),
    movie_getinput      = movie and has(movie, "getinput"),
    movie_getmnemonic   = movie and has(movie, "getinputasmnemonic"),
    movie_play          = movie and has(movie, "play_from_start"),
    movie_save          = movie and has(movie, "save"),
    movie_stop          = movie and has(movie, "stop"),
}

-- ── Shared helpers & core command handlers ──────────────────────────────────

local function to_array_1based(raw)
    if not raw then return {} end
    local out = {}
    local i = raw[0] ~= nil and 0 or 1
    while raw[i] ~= nil do
        out[#out + 1] = raw[i]
        i = i + 1
    end
    return out
end

local function sorted_keys(t)
    local keys = {}
    for k in pairs(t) do keys[#keys + 1] = k end
    table.sort(keys)
    return keys
end

local function cmd_ping(p) return "pong" end

-- BizHawk's memory.getmemorydomainlist() hands us a 0-indexed Lua table. The
-- JSON encoder (correctly) sees non-1-indexed keys and serializes it as an
-- OBJECT (`{"0":"CARTRAM","1":"WRAM",...}`) rather than an ARRAY. Re-pack into
-- a contiguous 1-indexed array so the client side sees a clean JSON array.
local function memory_domain_list()
    if not CAPS.memory_get_memorydomain_list then return nil end
    local raw = memory.getmemorydomainlist()
    local out = {}
    -- Could be 0-indexed or 1-indexed depending on build; walk by ipairs from
    -- 0 in case key 0 is the first slot, then continue with positive keys.
    local i = raw[0] ~= nil and 0 or 1
    while raw[i] ~= nil do
        out[#out + 1] = raw[i]
        i = i + 1
    end
    return out
end

local function cmd_get_info(p)
    local paused = nil
    if CAPS.ispaused then paused = client.ispaused() == true end
    local debug_supported = false
    if CAPS.getregisters then
        local ok, regs = pcall(emu.getregisters)
        if ok and type(regs) == "table" and next(regs) ~= nil then
            debug_supported = true
        end
    end
    if not debug_supported and CAPS.available_scopes then
        local ok, scopes = pcall(event.availableScopes)
        if ok and type(scopes) == "table" and (scopes[0] ~= nil or scopes[1] ~= nil) then
            debug_supported = true
        end
    end
    return {
        system_id       = CAPS.getsystemid and emu.getsystemid() or nil,
        bizhawk_version = CAPS.getversion and client.getversion() or nil,
        rom_name        = CAPS.gameinfo_getromname and gameinfo.getromname() or nil,
        rom_hash      = CAPS.gameinfo_getromhash and gameinfo.getromhash() or nil,
        framecount    = CAPS.framecount and emu.framecount() or nil,
        paused        = paused,
        debug_supported = debug_supported,
        memory_domains = memory_domain_list(),
        -- Which domain is read/written when a memory tool call omits `domain`.
        -- Useful because BizHawk's "current" domain can drift after savestate
        -- loads or other Lua scripts changing it underneath us.
        current_memory_domain = CAPS.memory_get_current_memorydomain
            and memory.getcurrentmemorydomain() or nil,
        capabilities  = CAPS,
    }
end

local function do_pause()
    if client and has(client, "pause") then
        client.pause()
    elseif emu and has(emu, "pause") then
        emu.pause()
    else
        error("pause not available (neither client.pause nor emu.pause)")
    end
end

local function do_unpause()
    if client and has(client, "unpause") then
        client.unpause()
    elseif emu and has(emu, "unpause") then
        emu.unpause()
    else
        error("unpause not available (neither client.unpause nor emu.unpause)")
    end
end

local function is_paused()
    return CAPS.ispaused and client.ispaused() or false
end

-- Memory r/w. By default operates on the current "main memory" domain;
-- pass `domain` in params to target a specific named domain (use
-- list_memory_domains to discover names — they vary per system).
local function in_domain(domain, fn)
    if not domain then return fn() end
    if not CAPS.memory_use_memory_domain then
        error("memory.usememorydomain not available on this BizHawk build")
    end
    local prev = memory.getcurrentmemorydomain and memory.getcurrentmemorydomain() or nil
    local ok = memory.usememorydomain(domain)
    if not ok then
        local domains = memory_domain_list()
        if domains and #domains > 0 then
            error("unknown memory domain: " .. tostring(domain) .. " (available: " .. table.concat(domains, ", ") .. ")")
        end
        error("unknown memory domain: " .. tostring(domain))
    end
    local call_ok, r = pcall(fn)
    if prev then memory.usememorydomain(prev) end
    if not call_ok then error(r, 0) end
    return r
end

-- Read a single value of the given width ("u8"/"u16"/"u32") at `address` in the
-- CURRENT memory domain. Little-endian (BizHawk's default), matching the
-- read16/read32 tools. Shared by read_memory_widthed and the memory search.
local function read_at_width(address, width)
    if     width == "u8"  then return memory.read_u8(address)
    elseif width == "u16" then return memory.read_u16_le(address)
    elseif width == "u32" then return memory.read_u32_le(address)
    else error("width must be 'u8', 'u16', or 'u32' (got " .. tostring(width) .. ")") end
end

local function field_width_reader(width)
    if     width == "u8"    then return 1, CAPS.memory_read_u8 and memory.read_u8 or nil
    elseif width == "u16le" then return 2, CAPS.memory_read_u16_le and memory.read_u16_le or nil
    elseif width == "u16be" then return 2, CAPS.memory_read_u16_be and memory.read_u16_be or nil
    elseif width == "u32le" then return 4, CAPS.memory_read_u32_le and memory.read_u32_le or nil
    elseif width == "u32be" then return 4, CAPS.memory_read_u32_be and memory.read_u32_be or nil
    else error("width must be one of u8, u16le, u16be, u32le, u32be (got " .. tostring(width) .. ")") end
end

local function cmd_read_fields(p)
    local fields = assert(p.fields, "fields required (array of {domain, address, width})")
    if type(fields) ~= "table" then error("fields must be an array") end

    local values = {}
    for i, f in ipairs(fields) do
        if type(f) ~= "table" then error("fields[" .. i .. "] must be an object") end
        local domain = assert(f.domain, "fields[" .. i .. "].domain required")
        local addr   = assert(f.address, "fields[" .. i .. "].address required")
        local width  = assert(f.width, "fields[" .. i .. "].width required")
        if type(addr) ~= "number" or addr < 0 or math.floor(addr) ~= addr then
            error("fields[" .. i .. "].address must be a non-negative integer")
        end
        local wsize, reader = field_width_reader(width)
        if not reader then
            error("memory reader for width " .. tostring(width) .. " is not available on this BizHawk build")
        end
        values[i] = in_domain(domain, function()
            if CAPS.memory_get_memorydomainsize then
                local size = memory.getmemorydomainsize(domain)
                if addr + wsize > size then
                    error(string.format(
                        "address 0x%X (%d) with width %s (%d bytes) exceeds domain %s size (%d bytes)",
                        addr, addr, width, wsize, domain, size
                    ))
                end
            end
            return reader(addr)
        end)
    end

    local screenshot_error = nil
    if p.screenshot_path ~= nil then
        if not CAPS.screenshot then
            screenshot_error = "client.screenshot not available"
        else
            local ok, err = pcall(client.screenshot, p.screenshot_path)
            if not ok then
                screenshot_error = tostring(err)
            end
        end
    end

    return {
        values = values,
        screenshot_error = screenshot_error,
    }
end

local function field_width_writer(width)
    if     width == "u8"    then return 1, 0xFF,       CAPS.memory_write_u8 and memory.write_u8 or nil
    elseif width == "u16le" then return 2, 0xFFFF,     CAPS.memory_write_u16_le and memory.write_u16_le or nil
    elseif width == "u16be" then return 2, 0xFFFF,     CAPS.memory_write_u16_be and memory.write_u16_be or nil
    elseif width == "u32le" then return 4, 0xFFFFFFFF, CAPS.memory_write_u32_le and memory.write_u32_le or nil
    elseif width == "u32be" then return 4, 0xFFFFFFFF, CAPS.memory_write_u32_be and memory.write_u32_be or nil
    else error("width must be one of u8, u16le, u16be, u32le, u32be (got " .. tostring(width) .. ")") end
end

local function cmd_write_fields(p)
    local writes = assert(p.writes, "writes required (array of {domain, address, width, value})")
    if type(writes) ~= "table" then error("writes must be an array") end

    -- Validate all entries before mutating memory
    local resolved = {}
    for i, w in ipairs(writes) do
        if type(w) ~= "table" then error("writes[" .. i .. "] must be an object") end
        local domain = assert(w.domain, "writes[" .. i .. "].domain required")
        local addr   = assert(w.address, "writes[" .. i .. "].address required")
        local width  = assert(w.width, "writes[" .. i .. "].width required")
        local val    = assert(w.value, "writes[" .. i .. "].value required")
        if type(addr) ~= "number" or addr < 0 or math.floor(addr) ~= addr then
            error("writes[" .. i .. "].address must be a non-negative integer")
        end
        local wsize, wmax, writer = field_width_writer(width)
        if not writer then
            error("memory writer for width " .. tostring(width) .. " is not available on this BizHawk build")
        end
        if type(val) ~= "number" or math.floor(val) ~= val or val < 0 or val > wmax then
            error(string.format("writes[%d].value %s out of range for %s (0..%d)", i, tostring(val), width, wmax))
        end
        in_domain(domain, function()
            if CAPS.memory_get_memorydomainsize then
                local size = memory.getmemorydomainsize(domain)
                if addr + wsize > size then
                    error(string.format(
                        "address 0x%X (%d) with width %s (%d bytes) exceeds domain %s size (%d bytes)",
                        addr, addr, width, wsize, domain, size
                    ))
                end
            end
        end)
        resolved[i] = { domain = domain, addr = addr, writer = writer, val = val }
    end

    for _, r in ipairs(resolved) do
        in_domain(r.domain, function()
            r.writer(r.addr, r.val)
        end)
    end
    return { written = #resolved }
end

local function cmd_read8(p)
    local addr = assert(p.address, "address required")
    return in_domain(p.domain, function() return memory.read_u8(addr) end)
end
local function cmd_read16(p)
    local addr = assert(p.address, "address required")
    return in_domain(p.domain, function() return memory.read_u16_le(addr) end)
end
local function cmd_read32(p)
    local addr = assert(p.address, "address required")
    return in_domain(p.domain, function() return memory.read_u32_le(addr) end)
end
local function cmd_write8(p)
    local addr = assert(p.address, "address required")
    local val  = assert(p.value,   "value required")
    in_domain(p.domain, function() memory.write_u8(addr, val) end)
    return true
end
local function cmd_write16(p)
    local addr = assert(p.address, "address required")
    local val  = assert(p.value,   "value required")
    in_domain(p.domain, function() memory.write_u16_le(addr, val) end)
    return true
end
local function cmd_write32(p)
    local addr = assert(p.address, "address required")
    local val  = assert(p.value,   "value required")
    in_domain(p.domain, function() memory.write_u32_le(addr, val) end)
    return true
end

local function cmd_read_range(p)
    local addr = assert(p.address, "address required")
    local len  = assert(p.length,  "length required")
    if len > 4096 then error("length exceeds 4096 byte limit") end
    return in_domain(p.domain, function()
        local bytes = {}
        for i = 0, len - 1 do bytes[i + 1] = memory.read_u8(addr + i) end
        return bytes
    end)
end

local function cmd_write_range(p)
    local addr  = assert(p.address, "address required")
    local bytes = assert(p.bytes,   "bytes required")
    if #bytes > 4096 then error("byte count exceeds 4096 limit") end
    return in_domain(p.domain, function()
        for i, b in ipairs(bytes) do memory.write_u8(addr + i - 1, b) end
        return { written = #bytes }
    end)
end

-- Shared bulk-read caps and helpers (used by modules/search.lua and modules/debug.lua).
local SEARCH_BULK_CAP   = 16 * 1024 * 1024  -- max bytes/scan via bulk read
local SEARCH_LOOP_CAP   = 262144            -- max bytes/scan via read_u8 fallback
local SEARCH_RESULT_MAX = 5000              -- hard ceiling on returned offsets

local function width_meta(width)
    if     width == "u8"  then return 1, 0xFF
    elseif width == "u16" then return 2, 0xFFFF
    elseif width == "u32" then return 4, 0xFFFFFFFF
    else error("width must be 'u8', 'u16', or 'u32' (got " .. tostring(width) .. ")") end
end

-- Bulk-read `len` bytes from `addr` in the CURRENT domain into a 1-indexed Lua
-- array, or return nil if this build exposes no bulk reader (caller loops).
-- BizHawk's bulk readers are 0-indexed; re-pack to 1-indexed.
local function bulk_read_bytes(addr, len)
    local raw
    if     CAPS.memory_read_bytes_as_array then raw = memory.read_bytes_as_array(addr, len)
    elseif CAPS.memory_readbyterange       then raw = memory.readbyterange(addr, len)
    else return nil end
    local out = {}
    local base = (raw[0] ~= nil) and 0 or 1
    for i = 0, len - 1 do out[i + 1] = raw[base + i] end
    return out
end

local function cmd_list_memory_domains(p)
    if not CAPS.memory_get_memorydomain_list then
        error("memory.getmemorydomainlist not available")
    end
    return memory_domain_list()
end

-- Joypad. p.buttons is a table like {A=true, Up=true, Start=true}.
-- p.player defaults to 1.
local function set_joypad(buttons, player)
    if not CAPS.joypad_set then error("joypad.set not available") end
    joypad.set(buttons or {}, player or 1)
end

local function cmd_press_buttons(p)
    local buttons = assert(p.buttons, "buttons required (table like {A=true, Up=true})")
    set_joypad(buttons, p.player or 1)
    return true
end

-- Set several controllers for the SAME upcoming frame. `p.players` is an array
-- of { player = N, buttons = {A=true, ...} }. The bridge does exactly one
-- emu.frameadvance() per tick, so two separate press_buttons calls land on
-- DIFFERENT frames; applying them all here, before the next single frame
-- advance, makes them act simultaneously (e.g. P1 + P2 in a 2-player game).
local function cmd_press_buttons_multi(p)
    local players = assert(p.players, "players required (array of {player, buttons})")
    if type(players) ~= "table" then error("players must be an array") end
    local applied = {}
    for _, entry in ipairs(players) do
        local player  = (type(entry) == "table" and entry.player)  or 1
        local buttons = (type(entry) == "table" and entry.buttons) or {}
        set_joypad(buttons, player)
        applied[#applied + 1] = player
    end
    return { players = applied }
end

-- Batched input playback. Takes a list of per-frame inputs and runs them
-- entirely server-side — one bridge round-trip per BATCH instead of per
-- frame. Each frame entry is `{ buttons = {A=true,...}, player = 1 }`.
-- The bridge does NOT poll its outer loop during this call, so other RPCs
-- (and the heartbeat) are stalled until the batch finishes. For
-- responsiveness, callers should chunk long sequences into multiple
-- play_input_sequence calls of a few hundred frames each.
--
-- Optional observation params (since v0.1.4):
--   p.screenshot_every  — capture a PNG every N frames (also captures the
--                         final frame regardless of remainder). Requires
--                         client.screenshot to be available on this build.
--   p.screenshot_dir    — directory for PNGs (default: C:/temp on Windows,
--                         /tmp elsewhere; caller should ensure it exists)
--   p.screenshot_prefix — filename prefix (default: "obs")
--
-- Optional observation params (since v0.1.5):
--   p.observe_memory    — array of {name, domain, address, width} reads
--                         to perform at each observation point. width is
--                         "u8" | "u16" | "u32". Results land in each
--                         observation as `memory = { name = value, ... }`.
--   p.stop_on_memory_change — {domain, address, width} — record this
--                         value at the start, abort play the moment it
--                         changes. Result includes stopped_early=true and
--                         stop_reason='memory_changed'. The final
--                         observation (if screenshot/memory enabled) is
--                         always captured at the stop frame.
local function read_memory_widthed(domain, address, width)
    return in_domain(domain, function() return read_at_width(address, width) end)
end

local function cmd_play_input_sequence(p)
    if not CAPS.joypad_set    then error("joypad.set not available") end
    if not CAPS.frameadvance  then error("emu.frameadvance not available") end
    local frames = assert(p.frames, "frames required (array of {buttons, player?} objects)")
    if type(frames) ~= "table" then error("frames must be an array") end

    local screenshot_every  = p.screenshot_every
    local screenshot_dir    = p.screenshot_dir    or "C:/temp"
    local screenshot_prefix = p.screenshot_prefix or "obs"
    if screenshot_every and not CAPS.screenshot then
        error("screenshot_every requested but client.screenshot is not available on this build")
    end

    local observe_memory = p.observe_memory  -- nil or array of {name, domain, address, width}
    local stop_spec      = p.stop_on_memory_change  -- nil or {domain, address, width}

    -- Capture initial value for stop-on-change
    local stop_initial = nil
    if stop_spec then
        stop_initial = read_memory_widthed(stop_spec.domain, stop_spec.address, stop_spec.width)
    end

    local observations = {}
    local count   = 0
    local total   = #frames
    local stopped = false
    local stop_reason = nil

    -- Helper: capture an observation at the current frame.
    local function capture_observation()
        local obs = { frame_offset = count }
        if screenshot_every then
            local path = string.format("%s/%s-%04d.png", screenshot_dir, screenshot_prefix, count)
            client.screenshot(path)
            obs.path = path
        end
        if observe_memory then
            local mem = {}
            for _, spec in ipairs(observe_memory) do
                mem[spec.name] = read_memory_widthed(spec.domain, spec.address, spec.width)
            end
            obs.memory = mem
        end
        table.insert(observations, obs)
    end

    local was_paused = is_paused()
    if was_paused and CAPS.unpause then do_unpause() end
    local temp_fast = (p.fast == true) and CAPS.limitframerate and (speed_state.unthrottled ~= true)
    if temp_fast then emu.limitframerate(false) end
    local loop_ok, loop_err = pcall(function()
        for i, frame in ipairs(frames) do
            local buttons = (type(frame) == "table" and frame.buttons) or {}
            local player  = (type(frame) == "table" and frame.player) or 1
            joypad.set(buttons, player)
            bp_paused_during_step = false
            emu.frameadvance()
            count = count + 1

            -- Stop early if a pause_on_hit breakpoint paused emulation during this frame
            if bp_paused_during_step then
                stopped = true
                stop_reason = "breakpoint"
                if screenshot_every or observe_memory then
                    capture_observation()
                end
                break
            end

            -- Check stop condition AFTER the frame advances
            if stop_spec then
                local cur = read_memory_widthed(stop_spec.domain, stop_spec.address, stop_spec.width)
                if cur ~= stop_initial then
                    stopped = true
                    stop_reason = "memory_changed"
                    -- Always capture the stop frame as an observation (regardless of screenshot_every cadence)
                    if screenshot_every or observe_memory then
                        capture_observation()
                    end
                    break
                end
            end

            -- Periodic observation (only if we didn't already capture for stop)
            if (screenshot_every or observe_memory) and (count % (screenshot_every or 0xFFFF) == 0 or count == total) then
                capture_observation()
            end
        end
    end)
    if temp_fast then emu.limitframerate(true) end
    if was_paused and CAPS.pause then do_pause() end
    if not loop_ok then error(loop_err, 0) end

    return {
        played = count,
        final_framecount = CAPS.framecount and emu.framecount() or nil,
        observations = observations,
        stopped_early = stopped,
        stop_reason = stop_reason,
    }
end

local function cmd_pause(p)
    do_pause(); return true
end
local function cmd_unpause(p)
    do_unpause(); return true
end
local function cmd_frame_advance(p)
    if not CAPS.frameadvance then error("emu.frameadvance not available") end
    local n = p.count or 1
    local was_paused = is_paused()
    if was_paused and CAPS.unpause then do_unpause() end
    local temp_fast = (p.fast == true) and CAPS.limitframerate and (speed_state.unthrottled ~= true)
    if temp_fast then emu.limitframerate(false) end
    local loop_ok, loop_err = pcall(function()
        for _ = 1, n do
            bp_paused_during_step = false
            emu.frameadvance()
            if bp_paused_during_step then break end
        end
    end)
    if temp_fast then emu.limitframerate(true) end
    if was_paused and CAPS.pause then do_pause() end
    if not loop_ok then error(loop_err, 0) end
    return CAPS.framecount and emu.framecount() or nil
end
local function cmd_reset(p)
    if not CAPS.reboot_core then error("client.reboot_core not available") end
    client.reboot_core(); return true
end

local function cmd_screenshot(p)
    if not CAPS.screenshot then error("client.screenshot not available") end
    local path = assert(p.path, "path required (BizHawk's client.screenshot needs an explicit path)")
    client.screenshot(path)
    return path
end

local function cmd_save_state(p)
    if not CAPS.savestate_save then error("savestate.save not available") end
    local path = assert(p.path, "path required (BizHawk savestates are file-based)")
    savestate.save(path)
    return { path = path }
end
local function cmd_load_state(p)
    if not CAPS.savestate_load then error("savestate.load not available") end
    local path = assert(p.path, "path required")
    savestate.load(path)
    return { path = path }
end

-- ── Dispatch table & modules ────────────────────────────────────────────────

local HANDLERS = {
    ping                 = cmd_ping,
    get_info             = cmd_get_info,
    read_fields          = cmd_read_fields,
    write_fields         = cmd_write_fields,
    read8                = cmd_read8,
    read16               = cmd_read16,
    read32               = cmd_read32,
    write8               = cmd_write8,
    write16              = cmd_write16,
    write32              = cmd_write32,
    read_range           = cmd_read_range,
    write_range          = cmd_write_range,
    list_memory_domains  = cmd_list_memory_domains,
    press_buttons        = cmd_press_buttons,
    press_buttons_multi  = cmd_press_buttons_multi,
    play_input_sequence  = cmd_play_input_sequence,
    pause                = cmd_pause,
    unpause              = cmd_unpause,
    frame_advance        = cmd_frame_advance,
    reset                = cmd_reset,
    screenshot           = cmd_screenshot,
    save_state           = cmd_save_state,
    load_state           = cmd_load_state,
}

local ctx = {
    CAPS                  = CAPS,
    has                   = has,
    in_domain             = in_domain,
    bulk_read_bytes       = bulk_read_bytes,
    read_memory_widthed   = read_memory_widthed,
    width_meta            = width_meta,
    read_at_width         = read_at_width,
    to_array_1based       = to_array_1based,
    sorted_keys           = sorted_keys,
    is_paused             = is_paused,
    do_pause              = do_pause,
    do_unpause            = do_unpause,
    get_bp_paused         = function() return bp_paused_during_step end,
    set_bp_paused         = function(v) bp_paused_during_step = v == true end,
    speed_state           = speed_state,
    SEARCH_BULK_CAP       = SEARCH_BULK_CAP,
    SEARCH_LOOP_CAP       = SEARCH_LOOP_CAP,
    SEARCH_RESULT_MAX     = SEARCH_RESULT_MAX,
    clear_all_breakpoints = function() return {} end,
    clear_all_snapshots   = function() return {} end,
    clear_all_mem_states  = function() return {} end,
}

for _, mod_name in ipairs({ "search", "debug", "lifecycle", "movie" }) do
    require("modules." .. mod_name)(ctx, HANDLERS)
end

local function dispatch(cmd)
    if not cmd.method then
        return nil, { code = -32600, message = "missing method field" }
    end
    local handler = HANDLERS[cmd.method]
    if not handler then
        return nil, { code = -32601, message = "unknown method: " .. cmd.method }
    end
    local ok, result = pcall(handler, cmd.params or {})
    if not ok then
        return nil, { code = -32603, message = tostring(result) }
    end
    return result, nil
end

-- ── Per-frame round trip with the external server ──────────────────────────
--
-- API notes (from BizHawk 2.11's Lua/_docs_luacats/comm.d.lua):
--   * `comm.socketServerSend(s)` returns an INTEGER (status / bytes sent).
--     Pure send — does NOT return the reply.
--   * `comm.socketServerResponse()` reads the next message from the socket.
--     CRITICAL: "all responses must be of the form `{msg.Length:D} {msg}`
--     i.e. prefixed with the length in base-10 and a space." That applies
--     to INCOMING messages too — BizHawk's parser silently discards lines
--     that aren't length-prefixed. The Node side prefixes everything before
--     writing, so by the time the response gets here BizHawk has already
--     stripped the prefix and we receive just `<msg>` (no length, no newline).
--
-- Pattern: receive at start of frame (reads response to previous frame's
-- send), then send for this frame. Decouples send and receive across a full
-- frame boundary (~16ms) so the receive timeout doesn't have to be tuned to
-- network round-trip time.
local function tick()
    -- Step 1: receive response from PREVIOUS frame's send (if any).
    local incoming = comm.socketServerResponse()

    if incoming and type(incoming) == "string" and #incoming > 0 then
        incoming = incoming:gsub("[\r\n]+$", "")
        if incoming ~= "NONE" and #incoming > 0 then
            local parse_ok, cmd = pcall(json.decode, incoming)
            if parse_ok and type(cmd) == "table" then
                local result, rpc_err = dispatch(cmd)
                if rpc_err then
                    pending_result = { id = cmd.id, error = rpc_err }
                else
                    pending_result = { id = cmd.id, result = result }
                end
            else
                pending_result = { id = nil, error = { code = -32700, message = "parse error" } }
            end
        end
    end

    -- Step 2: send for THIS frame.
    local outgoing
    if pending_result then
        outgoing = "RESULT " .. json.encode(pending_result)
        pending_result = nil
    else
        outgoing = "READY"
    end
    comm.socketServerSend(outgoing .. "\n")
end

-- ── Startup ────────────────────────────────────────────────────────────────

console.log("[mcp-bizhawk] bridge starting")

if not (comm and comm.socketServerSend and comm.socketServerResponse) then
    console.log("[mcp-bizhawk] FATAL: comm.socketServer* not available — launch BizHawk with --socket_ip / --socket_port flags pointing at a running mcp-bizhawk server")
    return
end

local ip   = comm.socketServerGetIp   and comm.socketServerGetIp()   or "(unknown)"
local port = comm.socketServerGetPort and comm.socketServerGetPort() or "(unknown)"
console.log(string.format("[mcp-bizhawk] socket server target: %s:%s", tostring(ip), tostring(port)))

-- Receive timeout for socketServerResponse(). Default BizHawk timeout (5ms)
-- is fine in steady state — replies are sitting in the socket buffer by the
-- time we poll for them — but a slightly longer window costs us nothing and
-- absorbs occasional jitter (GC pause on the Node side, OS scheduling, etc).
if comm.socketServerSetTimeout then
    comm.socketServerSetTimeout(50)
    console.log("[mcp-bizhawk] socket receive timeout set to 50ms")
end

-- Clean up any registered breakpoints, snapshots, and in-memory states on exit/reload.
if CAPS.onexit then
    event.onexit(function()
        ctx.clear_all_breakpoints()
        ctx.clear_all_mem_states()
        ctx.clear_all_snapshots()
    end)
end

-- Default to hold-while-idle so the ROM stays paused between agent commands.
if CAPS.pause then
    do_pause()
    console.log("[mcp-bizhawk] hold-while-idle enabled (core paused; unpause in UI or call bizhawk_unpause to run)")
end

console.log("[mcp-bizhawk] poll loop active — bridge is polling once per tick")

-- Per-tick poll. Run forever. Yields when paused so frames do not advance.
local last_connection_state = comm.socketServerIsConnected and comm.socketServerIsConnected() or true
local tick_count = 0
while true do
    tick_count = tick_count + 1

    -- Watch for connection state changes (cheap to check once per second).
    if tick_count % 60 == 0 and comm.socketServerIsConnected then
        local connected = comm.socketServerIsConnected()
        if connected ~= last_connection_state then
            console.log("[mcp-bizhawk] socket connected = " .. tostring(connected))
            last_connection_state = connected
        end
    end

    tick()
    if is_paused() and CAPS.yield then
        emu.yield()
    else
        emu.frameadvance()
    end
end
