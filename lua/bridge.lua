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
    framecount   = emu and has(emu, "framecount"),
    frameadvance = emu and has(emu, "frameadvance"),
    yield        = emu and has(emu, "yield"),
    getsystemid  = emu and has(emu, "getsystemid"),
    -- client (BizHawk 2.11 exposes pause/unpause/ispaused on client, not emu)
    pause        = (client and has(client, "pause")) or (emu and has(emu, "pause")),
    unpause      = (client and has(client, "unpause")) or (emu and has(emu, "unpause")),
    ispaused     = client and has(client, "ispaused"),
    reboot_core  = client and has(client, "reboot_core"),
    openrom      = client and has(client, "openrom"),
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

-- ── Command handlers ────────────────────────────────────────────────────────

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

-- ── Memory search ───────────────────────────────────────────────────────────
--
-- Two modes, mirroring a Cheat-Engine "first scan" / "next scan" workflow:
--   * FIRST scan: no `addresses` given — sweep a contiguous region of the
--     domain for cells equal to `value` and return the matching offsets.
--   * NEXT scan: `addresses` given (the offsets a prior scan returned) — re-read
--     only those and keep the ones that STILL equal `value`. Exact and cheap.
--
-- The first scan briefly stalls the emulator (it runs synchronously inside one
-- bridge tick). We bulk-read the region in one engine call when the build
-- exposes a bulk reader, and fall back to a read_u8 loop (with a tighter cap)
-- otherwise.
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

local function cmd_search_memory(p)
    local value = assert(p.value, "value required")
    local width = p.width or "u16"
    local wbytes, wmax = width_meta(width)
    if value < 0 or value > wmax then
        error(string.format("value %d out of range for width %s (0..%d)", value, width, wmax))
    end
    local cap = p.max_results or 200
    if cap < 1 then cap = 1 elseif cap > SEARCH_RESULT_MAX then cap = SEARCH_RESULT_MAX end

    -- NEXT scan: filter a caller-supplied candidate set.
    if p.addresses ~= nil then
        if type(p.addresses) ~= "table" then error("addresses must be an array of domain offsets") end
        return in_domain(p.domain, function()
            local kept, total = {}, 0
            for _, addr in ipairs(p.addresses) do
                if read_at_width(addr, width) == value then
                    total = total + 1
                    if #kept < cap then kept[#kept + 1] = addr end
                end
            end
            return { mode = "next", addresses = kept, count = total,
                     candidates = #p.addresses, truncated = total > #kept }
        end)
    end

    -- FIRST scan: sweep a contiguous region.
    local aligned = p.aligned
    if aligned == nil then aligned = true end
    local step  = aligned and wbytes or 1
    local start = p.start or 0
    if start < 0 then error("start must be >= 0") end

    local length = p.length
    if not length then
        if not CAPS.memory_get_memorydomainsize then
            error("no `length` given and memory.getmemorydomainsize is unavailable on this build — pass start+length to bound the scan")
        end
        local size = p.domain and memory.getmemorydomainsize(p.domain) or memory.getmemorydomainsize()
        length = size - start
    end
    if length < wbytes then error("scan range smaller than one " .. width .. " value") end

    local have_bulk = CAPS.memory_read_bytes_as_array or CAPS.memory_readbyterange
    local cap_bytes = have_bulk and SEARCH_BULK_CAP or SEARCH_LOOP_CAP
    if length > cap_bytes then
        error(string.format("scan length %d exceeds the per-call cap of %d bytes (%s) — narrow with start+length and chunk",
            length, cap_bytes, have_bulk and "bulk read" or "no bulk-read API on this build"))
    end

    return in_domain(p.domain, function()
        local bytes = bulk_read_bytes(start, length)  -- 1-indexed, or nil
        local matches, total = {}, 0
        local o = 0
        while o <= length - wbytes do
            local v
            if bytes then
                if     width == "u8"  then v = bytes[o + 1]
                elseif width == "u16" then v = bytes[o + 1] + bytes[o + 2] * 256
                else                       v = bytes[o + 1] + bytes[o + 2] * 256 + bytes[o + 3] * 65536 + bytes[o + 4] * 16777216 end
            else
                v = read_at_width(start + o, width)
            end
            if v == value then
                total = total + 1
                if #matches < cap then matches[#matches + 1] = start + o end
            end
            o = o + step
        end
        return { mode = "first", addresses = matches, count = total,
                 scanned = length, truncated = total > #matches }
    end)
end

local function cmd_scan_pattern(p)
    local pbytes = p.bytes
    local masks  = p.masks
    if type(pbytes) ~= "table" or type(masks) ~= "table" then
        error("bytes and masks must be tables")
    end
    local pat_len = #pbytes
    if pat_len < 1 or pat_len > 256 then
        error("pattern length must be between 1 and 256 (got " .. tostring(pat_len) .. ")")
    end
    if #masks ~= pat_len then
        error(string.format("bytes and masks must have equal length (got %d and %d)", pat_len, #masks))
    end

    local pat = {}
    local any_nonzero = false
    for i = 1, pat_len do
        local b = pbytes[i]
        local m = masks[i]
        if type(b) ~= "number" or b < 0 or b > 255 then
            error(string.format("bytes[%d] must be a number in 0..255", i))
        end
        if type(m) ~= "number" or m < 0 or m > 255 then
            error(string.format("masks[%d] must be a number in 0..255", i))
        end
        if m ~= 0 then any_nonzero = true end
        pat[i] = b & m
    end
    if not any_nonzero then
        error("masks must contain at least one non-zero entry")
    end

    local start = p.start or 0
    if start < 0 then error("start must be >= 0") end

    local length = p.length
    if length == nil then
        if not CAPS.memory_get_memorydomainsize then
            error("no `length` given and memory.getmemorydomainsize is unavailable on this build — pass start+length to bound the scan")
        end
        local size = p.domain and memory.getmemorydomainsize(p.domain) or memory.getmemorydomainsize()
        length = size - start
    end
    if length < pat_len then
        error(string.format("scan length %d is smaller than pattern length %d", length, pat_len))
    end

    local have_bulk = CAPS.memory_read_bytes_as_array or CAPS.memory_readbyterange
    local cap_bytes = have_bulk and SEARCH_BULK_CAP or SEARCH_LOOP_CAP
    if length > cap_bytes then
        error(string.format("scan length %d exceeds the per-call cap of %d bytes (%s) — narrow with start+length and chunk",
            length, cap_bytes, have_bulk and "bulk read" or "no bulk-read API on this build"))
    end

    local cap = p.max_results or 200
    if cap < 1 then cap = 1 elseif cap > SEARCH_RESULT_MAX then cap = SEARCH_RESULT_MAX end

    return in_domain(p.domain, function()
        local bytes = bulk_read_bytes(start, length)  -- 1-indexed, or nil
        local matches, total = {}, 0
        local o = 0
        while o <= length - pat_len do
            local ok = true
            for i = 1, pat_len do
                local b = bytes and bytes[o + i] or memory.read_u8(start + o + i - 1)
                if (b & masks[i]) ~= pat[i] then
                    ok = false
                    break
                end
            end
            if ok then
                total = total + 1
                if #matches < cap then matches[#matches + 1] = start + o end
            end
            o = o + 1
        end
        local dom_name = p.domain or (CAPS.memory_get_current_memorydomain and memory.getcurrentmemorydomain() or "")
        return {
            addresses = matches,
            count     = total,
            scanned   = length,
            domain    = dom_name,
            truncated = total > #matches,
        }
    end)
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
    local loop_ok, loop_err = pcall(function()
        for _ = 1, n do
            bp_paused_during_step = false
            emu.frameadvance()
            if bp_paused_during_step then break end
        end
    end)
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

-- ── Debug: registers, disassembly, breakpoints ─────────────────────────────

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

local function available_scopes()
    if not CAPS.available_scopes then return {} end
    local ok, raw = pcall(event.availableScopes)
    if not ok then return {} end
    return to_array_1based(raw)
end

local function snapshot_registers()
    local raw = emu.getregisters()
    local out = {}
    for k, v in pairs(raw) do
        out[tostring(k)] = v
    end
    return out
end

local function sorted_keys(t)
    local keys = {}
    for k in pairs(t) do keys[#keys + 1] = k end
    table.sort(keys)
    return keys
end

local function cmd_get_registers(p)
    if not CAPS.getregisters then error("emu.getregisters is not available on this core/build") end
    local all = snapshot_registers()
    local result_regs = all
    if p.names ~= nil then
        if type(p.names) ~= "table" then error("names must be an array of register names") end
        result_regs = {}
        local missing = {}
        for _, name in ipairs(p.names) do
            if all[name] == nil then
                missing[#missing + 1] = tostring(name)
            else
                result_regs[name] = all[name]
            end
        end
        if #missing > 0 then
            error("unknown register(s): " .. table.concat(missing, ", ") ..
                  " (available: " .. table.concat(sorted_keys(all), ", ") .. ")")
        end
    end
    local cycles = nil
    if CAPS.totalexecutedcycles then
        local ok, c = pcall(emu.totalexecutedcycles)
        if ok then cycles = c end
    end
    return { registers = result_regs, cycles = cycles }
end

local function cmd_set_register(p)
    if not CAPS.setregister then error("emu.setregister is not available on this core/build") end
    local name = assert(p.name, "name required")
    local value = assert(p.value, "value required")
    if type(value) ~= "number" or math.floor(value) ~= value then
        error("value must be an integer")
    end
    if CAPS.getregisters then
        local all = snapshot_registers()
        if all[name] == nil then
            error("unknown register: " .. tostring(name) ..
                  " (available: " .. table.concat(sorted_keys(all), ", ") .. ")")
        end
    end
    emu.setregister(name, value)
    local new_val = value
    if CAPS.getregister then
        local ok, v = pcall(emu.getregister, name)
        if ok and v ~= nil then new_val = v end
    end
    return { name = name, value = new_val }
end

local function disasm_one(pc, domain)
    local ok, res
    if domain ~= nil then
        ok, res = pcall(emu.disassemble, pc, domain)
    else
        ok, res = pcall(emu.disassemble, pc)
    end
    if not ok then return nil, tostring(res) end
    if res == nil then return nil, "returned nil" end
    local text = res.disasm or res["disasm"]
    local len  = res.length or res["length"] or 1
    if type(len) ~= "number" or len <= 0 then len = 1 end
    return { address = pc, disasm = tostring(text or ""), length = len }, nil
end

local function cmd_disassemble(p)
    if not CAPS.disassemble then error("emu.disassemble is not available on this core/build") end
    local address = assert(p.address, "address required")
    if type(address) ~= "number" or address < 0 or math.floor(address) ~= address then
        error("address must be a non-negative integer")
    end
    local count = p.count or 16
    if type(count) ~= "number" or count < 1 then count = 1 end
    if count > 64 then count = 64 end
    count = math.floor(count)

    local domain = p.domain
    local instructions = {}
    local pc = address
    for i = 1, count do
        local insn, err = disasm_one(pc, domain)
        if not insn then
            if i == 1 then
                local sys = CAPS.getsystemid and emu.getsystemid() or "unknown"
                error(string.format(
                    "emu.disassemble failed at 0x%X (system=%s, domain=%s): %s",
                    pc, tostring(sys), tostring(domain or "default"), tostring(err)
                ))
            end
            break
        end
        instructions[#instructions + 1] = insn
        pc = pc + insn.length
    end
    return { instructions = instructions }
end

local MAX_BP_HITS = 200
local bp_active = {}   -- id -> { id, name, type, address, scope, pause_on_hit, capture_registers, capture_disasm, once, enabled }
local bp_hits   = {}   -- oldest first, max MAX_BP_HITS
local bp_dropped = 0

local function bus_register_fn(bp_type)
    if bp_type == "exec" then
        if event and has(event, "on_bus_exec") then return event.on_bus_exec end
        if event and has(event, "onmemoryexecute") then return event.onmemoryexecute end
    elseif bp_type == "read" then
        if event and has(event, "on_bus_read") then return event.on_bus_read end
        if event and has(event, "onmemoryread") then return event.onmemoryread end
    elseif bp_type == "write" then
        if event and has(event, "on_bus_write") then return event.on_bus_write end
        if event and has(event, "onmemorywrite") then return event.onmemorywrite end
    else
        error("type must be 'exec', 'read', or 'write' (got " .. tostring(bp_type) .. ")")
    end
    error("breakpoint event '" .. tostring(bp_type) .. "' is not available on this core/build")
end

local function clear_all_breakpoints()
    local removed = {}
    for id, bp in pairs(bp_active) do
        bp.enabled = false
        if CAPS.unregisterbyid then pcall(event.unregisterbyid, id) end
        removed[#removed + 1] = id
    end
    bp_active = {}
    return removed
end

local function matches_bp_filter(val, target, mask, op)
    if val == nil then return false end
    local v = mask and (val & mask) or val
    if     op == "eq" then return v == target
    elseif op == "ne" then return v ~= target
    elseif op == "lt" then return v <  target
    elseif op == "le" then return v <= target
    elseif op == "gt" then return v >  target
    elseif op == "ge" then return v >= target
    end
    return false
end

local function cmd_add_breakpoint(p)
    local bp_type = assert(p.type, "type required ('exec', 'read', or 'write')")
    local address = assert(p.address, "address required")
    if type(address) ~= "number" or address < 0 or math.floor(address) ~= address then
        error("address must be a non-negative integer")
    end
    local reg_fn = bus_register_fn(bp_type)

    local has_filter = (p.value ~= nil)
    local filter_value = p.value
    local filter_mask = p.mask
    local filter_op = p.op or "eq"
    local filter_target = nil
    if has_filter then
        if type(filter_value) ~= "number" or math.floor(filter_value) ~= filter_value then
            error("value must be an integer")
        end
        if filter_mask ~= nil and (type(filter_mask) ~= "number" or math.floor(filter_mask) ~= filter_mask) then
            error("mask must be an integer")
        end
        if filter_op ~= "eq" and filter_op ~= "ne" and filter_op ~= "lt"
           and filter_op ~= "le" and filter_op ~= "gt" and filter_op ~= "ge" then
            error("op must be one of eq, ne, lt, le, gt, ge (got " .. tostring(filter_op) .. ")")
        end
        filter_target = filter_mask and (filter_value & filter_mask) or filter_value
    elseif p.mask ~= nil or p.op ~= nil then
        error("mask and op require 'value' to be set")
    end

    local scope = p.scope
    if scope ~= nil then
        local scopes = available_scopes()
        if #scopes > 0 then
            local found = false
            for _, s in ipairs(scopes) do
                if s == scope then found = true; break end
            end
            if not found then
                error("unknown scope: " .. tostring(scope) .. " (available: " .. table.concat(scopes, ", ") .. ")")
            end
        end
    end

    local bp_name = p.name
    local pause_on_hit      = (p.pause_on_hit ~= false)
    local capture_registers = (p.capture_registers ~= false)
    local capture_disasm    = (p.capture_disasm == true)
    local once              = (p.once == true)

    local entry = {
        id = nil,
        name = bp_name,
        type = bp_type,
        address = address,
        scope = scope,
        pause_on_hit = pause_on_hit,
        capture_registers = capture_registers,
        capture_disasm = capture_disasm,
        once = once,
        value = has_filter and filter_value or nil,
        mask = has_filter and filter_mask or nil,
        op = has_filter and filter_op or nil,
        enabled = true,
    }

    local cb = function(addr, val, flags)
        if not entry.enabled then return end
        if has_filter and not matches_bp_filter(val, filter_target, filter_mask, filter_op) then return end
        local hit = {
            id    = entry.id,
            name  = entry.name,
            type  = entry.type,
            addr  = addr or entry.address,
            val   = val,
            flags = flags,
            frame = CAPS.framecount and emu.framecount() or nil,
        }
        if CAPS.totalexecutedcycles then
            local ok, c = pcall(emu.totalexecutedcycles)
            if ok then hit.cycle = c end
        end
        if entry.capture_registers and CAPS.getregisters then
            local ok, regs = pcall(snapshot_registers)
            if ok then hit.registers = regs end
        end
        if entry.capture_disasm and CAPS.disassemble then
            local insn = disasm_one(hit.addr, entry.scope)
            if insn then hit.disasm = insn.disasm end
        end

        if #bp_hits >= MAX_BP_HITS then
            table.remove(bp_hits, 1)
            bp_dropped = bp_dropped + 1
        end
        bp_hits[#bp_hits + 1] = hit

        if entry.once then
            entry.enabled = false
            if entry.id then
                bp_active[entry.id] = nil
                if CAPS.unregisterbyid then pcall(event.unregisterbyid, entry.id) end
            end
        end
        if entry.pause_on_hit and CAPS.pause then
            bp_paused_during_step = true
            pcall(do_pause)
        end
    end

    local ok, id_or_err
    if scope ~= nil then
        ok, id_or_err = pcall(reg_fn, cb, address, bp_name or ("mcp_bp_" .. bp_type), scope)
    elseif bp_name ~= nil then
        ok, id_or_err = pcall(reg_fn, cb, address, bp_name)
    else
        ok, id_or_err = pcall(reg_fn, cb, address)
    end
    if not ok or not id_or_err then
        error("failed to register " .. bp_type .. " breakpoint at " .. string.format("0x%X", address) .. ": " .. tostring(id_or_err))
    end

    entry.id = tostring(id_or_err)
    bp_active[entry.id] = entry
    return {
        id = entry.id,
        name = entry.name,
        type = entry.type,
        address = entry.address,
        scope = entry.scope,
        pause_on_hit = entry.pause_on_hit,
        capture_registers = entry.capture_registers,
        capture_disasm = entry.capture_disasm,
        once = entry.once,
        value = entry.value,
        mask = entry.mask,
        op = entry.op,
    }
end

local function cmd_remove_breakpoint(p)
    if p.all == true then
        local removed = clear_all_breakpoints()
        return { removed = removed, remaining = 0 }
    end
    local id = assert(p.id, "id required (or set all = true)")
    local entry = bp_active[id]
    if not entry then
        error("unknown breakpoint id: " .. tostring(id))
    end
    entry.enabled = false
    bp_active[id] = nil
    if CAPS.unregisterbyid then pcall(event.unregisterbyid, id) end
    local remaining = 0
    for _ in pairs(bp_active) do remaining = remaining + 1 end
    return { removed = { id }, remaining = remaining }
end

local function cmd_list_breakpoints(p)
    local list = {}
    for _, bp in pairs(bp_active) do
        list[#list + 1] = {
            id = bp.id,
            name = bp.name,
            type = bp.type,
            address = bp.address,
            scope = bp.scope,
            pause_on_hit = bp.pause_on_hit,
            capture_registers = bp.capture_registers,
            capture_disasm = bp.capture_disasm,
            once = bp.once,
            value = bp.value,
            mask = bp.mask,
            op = bp.op,
        }
    end
    return { breakpoints = list, scopes = available_scopes() }
end

local function cmd_get_breakpoint_hits(p)
    local limit = p.limit or 50
    if type(limit) ~= "number" or limit < 1 then limit = 1 end
    if limit > MAX_BP_HITS then limit = MAX_BP_HITS end
    limit = math.floor(limit)
    local clear = (p.clear ~= false)

    local take = math.min(limit, #bp_hits)
    local out = {}
    for i = 1, take do
        out[i] = bp_hits[i]
    end
    local dropped = bp_dropped
    if clear then
        for i = 1, take do
            table.remove(bp_hits, 1)
        end
        bp_dropped = 0
    end
    return { hits = out, dropped = dropped, remaining = #bp_hits }
end

-- ── Memory snapshots & diff ─────────────────────────────────────────────────

local MAX_SNAPSHOTS = 16
local mem_snapshots = {}
local next_snap_id = 1

local function read_region_bytes(domain, start, length)
    local have_bulk = CAPS.memory_read_bytes_as_array or CAPS.memory_readbyterange
    local cap_bytes = have_bulk and SEARCH_BULK_CAP or SEARCH_LOOP_CAP
    if length > cap_bytes then
        error(string.format(
            "snapshot length %d exceeds cap of %d bytes (%s) — pass start+length to narrow",
            length, cap_bytes, have_bulk and "bulk read" or "no bulk-read API on this build"
        ))
    end
    return in_domain(domain, function()
        if CAPS.memory_get_memorydomainsize then
            local size = domain and memory.getmemorydomainsize(domain) or memory.getmemorydomainsize()
            if start + length > size then
                error(string.format(
                    "range [0x%X, 0x%X) exceeds domain %s size (%d bytes)",
                    start, start + length, tostring(domain or "current"), size
                ))
            end
        end
        local bytes = bulk_read_bytes(start, length)
        if bytes then return bytes end
        local out = {}
        for i = 0, length - 1 do out[i + 1] = memory.read_u8(start + i) end
        return out
    end)
end

local function count_snapshots()
    local n = 0
    for _ in pairs(mem_snapshots) do n = n + 1 end
    return n
end

local function cmd_snapshot_save(p)
    local name = p.name
    if not name or name == "" then
        name = "snap-" .. tostring(next_snap_id)
        next_snap_id = next_snap_id + 1
    end
    if not mem_snapshots[name] and count_snapshots() >= MAX_SNAPSHOTS then
        error("maximum of " .. tostring(MAX_SNAPSHOTS) .. " snapshots reached — delete an existing snapshot first")
    end

    local domain = p.domain
    if not domain and CAPS.memory_get_current_memorydomain then
        domain = memory.getcurrentmemorydomain()
    end
    local start = p.start or 0
    if type(start) ~= "number" or start < 0 or math.floor(start) ~= start then
        error("start must be a non-negative integer")
    end
    local length = p.length
    if length == nil then
        if not CAPS.memory_get_memorydomainsize then
            error("length required (memory.getmemorydomainsize unavailable)")
        end
        local size = in_domain(domain, function()
            return domain and memory.getmemorydomainsize(domain) or memory.getmemorydomainsize()
        end)
        length = size - start
    end
    if type(length) ~= "number" or length < 1 or math.floor(length) ~= length then
        error("length must be a positive integer")
    end

    local bytes = read_region_bytes(domain, start, length)
    mem_snapshots[name] = {
        name = name,
        domain = domain,
        start = start,
        length = length,
        bytes = bytes,
    }
    return { name = name, domain = domain, start = start, length = length }
end

local function cmd_snapshot_diff(p)
    local name = assert(p.name, "name required")
    local snap = mem_snapshots[name]
    if not snap then
        local names = sorted_keys(mem_snapshots)
        local avail = #names > 0 and table.concat(names, ", ") or "(none)"
        error("unknown snapshot: " .. tostring(name) .. " (available: " .. avail .. ")")
    end

    local start = p.start ~= nil and p.start or snap.start
    if type(start) ~= "number" or math.floor(start) ~= start or start < snap.start or start >= snap.start + snap.length then
        error(string.format("start must be within snapshot range [0x%X, 0x%X)", snap.start, snap.start + snap.length))
    end
    local length = p.length ~= nil and p.length or (snap.start + snap.length - start)
    if type(length) ~= "number" or math.floor(length) ~= length or length < 1 or start + length > snap.start + snap.length then
        error(string.format("diff range [0x%X, 0x%X) exceeds snapshot range [0x%X, 0x%X)", start, start + length, snap.start, snap.start + snap.length))
    end

    local mode = p.mode or "changed"
    if mode ~= "changed" and mode ~= "increased" and mode ~= "decreased" and mode ~= "unchanged" then
        error("mode must be 'changed', 'increased', 'decreased', or 'unchanged' (got " .. tostring(mode) .. ")")
    end
    local max_results = p.max_results or 100
    if type(max_results) ~= "number" or max_results < 1 then max_results = 1 end
    if max_results > 1000 then max_results = 1000 end
    max_results = math.floor(max_results)

    local cur_bytes = read_region_bytes(snap.domain, start, length)
    local base_offset = start - snap.start
    local changes = {}
    local total_matches = 0
    for i = 1, length do
        local before = snap.bytes[base_offset + i]
        local after  = cur_bytes[i]
        local match = false
        if     mode == "changed"   then match = (after ~= before)
        elseif mode == "increased" then match = (after >  before)
        elseif mode == "decreased" then match = (after <  before)
        elseif mode == "unchanged" then match = (after == before)
        end
        if match then
            total_matches = total_matches + 1
            if #changes < max_results then
                changes[#changes + 1] = {
                    address = start + i - 1,
                    before = before,
                    after = after,
                    delta = after - before,
                }
            end
        end
    end

    return {
        name = snap.name,
        domain = snap.domain,
        start = start,
        length = length,
        mode = mode,
        total_matches = total_matches,
        truncated = total_matches > #changes,
        changes = changes,
    }
end

local function cmd_snapshot_list(p)
    local out = {}
    for _, name in ipairs(sorted_keys(mem_snapshots)) do
        local s = mem_snapshots[name]
        out[#out + 1] = { name = s.name, domain = s.domain, start = s.start, length = s.length }
    end
    return { snapshots = out }
end

local function cmd_snapshot_delete(p)
    if p.all == true then
        local deleted = sorted_keys(mem_snapshots)
        mem_snapshots = {}
        return { deleted = deleted, remaining = 0 }
    end
    local name = assert(p.name, "name required (or set all = true)")
    if not mem_snapshots[name] then
        error("unknown snapshot: " .. tostring(name))
    end
    mem_snapshots[name] = nil
    return { deleted = { name }, remaining = count_snapshots() }
end

-- ── In-memory savestates ────────────────────────────────────────────────────

local MAX_MEM_STATES = 16
local mem_states = {}
local next_mem_state_id = 1

local function count_mem_states()
    local n = 0
    for _ in pairs(mem_states) do n = n + 1 end
    return n
end

local function clear_all_mem_states()
    local deleted = sorted_keys(mem_states)
    if CAPS.memstate_clear then
        pcall(memorysavestate.clearstatesfrommemory)
    elseif CAPS.memstate_del then
        for _, s in pairs(mem_states) do
            pcall(memorysavestate.removestate, s.id)
        end
    end
    mem_states = {}
    return deleted
end

local function cmd_mem_state_save(p)
    if not CAPS.memstate_save then error("memorysavestate.savecorestate not available on this build") end
    local name = p.name
    if not name or name == "" then
        name = "state-" .. tostring(next_mem_state_id)
        next_mem_state_id = next_mem_state_id + 1
    end
    if not mem_states[name] and count_mem_states() >= MAX_MEM_STATES then
        error("maximum of " .. tostring(MAX_MEM_STATES) .. " in-memory states reached — delete an existing state first")
    end
    local prev = mem_states[name]
    local id = memorysavestate.savecorestate()
    if prev and CAPS.memstate_del then
        pcall(memorysavestate.removestate, prev.id)
    end
    local frame = CAPS.framecount and emu.framecount() or nil
    mem_states[name] = { name = name, id = tostring(id), frame = frame }
    return { name = name, frame = frame }
end

local function cmd_mem_state_load(p)
    if not CAPS.memstate_load then error("memorysavestate.loadcorestate not available on this build") end
    local name = assert(p.name, "name required")
    local s = mem_states[name]
    if not s then
        local names = sorted_keys(mem_states)
        local avail = #names > 0 and table.concat(names, ", ") or "(none)"
        error("unknown in-memory state: " .. tostring(name) .. " (available: " .. avail .. ")")
    end
    memorysavestate.loadcorestate(s.id)
    local frame = CAPS.framecount and emu.framecount() or s.frame
    return { name = name, frame = frame }
end

local function cmd_mem_state_list(p)
    local out = {}
    for _, name in ipairs(sorted_keys(mem_states)) do
        local s = mem_states[name]
        out[#out + 1] = { name = s.name, frame = s.frame }
    end
    return { states = out }
end

local function cmd_mem_state_delete(p)
    if p.all == true then
        local deleted = clear_all_mem_states()
        return { deleted = deleted, remaining = 0 }
    end
    local name = assert(p.name, "name required (or set all = true)")
    local s = mem_states[name]
    if not s then
        error("unknown in-memory state: " .. tostring(name))
    end
    if CAPS.memstate_del then pcall(memorysavestate.removestate, s.id) end
    mem_states[name] = nil
    return { deleted = { name }, remaining = count_mem_states() }
end

-- ── SNES / NES layer toggles ────────────────────────────────────────────────

local function layer_table_for_system()
    local sys = CAPS.getsystemid and emu.getsystemid() or "unknown"
    if sys == "SNES" then
        if not snes then error("snes Lua library is not available on this build") end
        return sys, {
            bg1  = { get = snes.getlayer_bg_1,  set = snes.setlayer_bg_1 },
            bg2  = { get = snes.getlayer_bg_2,  set = snes.setlayer_bg_2 },
            bg3  = { get = snes.getlayer_bg_3,  set = snes.setlayer_bg_3 },
            bg4  = { get = snes.getlayer_bg_4,  set = snes.setlayer_bg_4 },
            obj1 = { get = snes.getlayer_obj_1, set = snes.setlayer_obj_1 },
            obj2 = { get = snes.getlayer_obj_2, set = snes.setlayer_obj_2 },
            obj3 = { get = snes.getlayer_obj_3, set = snes.setlayer_obj_3 },
            obj4 = { get = snes.getlayer_obj_4, set = snes.setlayer_obj_4 },
        }
    elseif sys == "NES" then
        if not nes then error("nes Lua library is not available on this build") end
        return sys, {
            background = { get = nes.getdispbackground, set = nes.setdispbackground },
            sprites    = { get = nes.getdispsprites,    set = nes.setdispsprites },
        }
    end
    error("layer toggles are only supported on SNES and NES (current system: " .. tostring(sys) .. ")")
end

local function read_all_layers(tbl)
    local out = {}
    for k, entry in pairs(tbl) do
        if entry.get then
            out[k] = entry.get() == true
        end
    end
    return out
end

local function cmd_layers_get(p)
    local sys, tbl = layer_table_for_system()
    return { system = sys, layers = read_all_layers(tbl) }
end

local function cmd_layers_set(p)
    local sys, tbl = layer_table_for_system()
    local req = assert(p.layers, "layers object required")
    if type(req) ~= "table" then error("layers must be an object mapping layer names to booleans") end
    -- Validate all keys and values before applying
    for k, v in pairs(req) do
        if not tbl[k] then
            error("unknown layer '" .. tostring(k) .. "' for " .. sys .. " (available: " .. table.concat(sorted_keys(tbl), ", ") .. ")")
        end
        if type(v) ~= "boolean" then
            error("layer '" .. tostring(k) .. "' value must be a boolean")
        end
        if not tbl[k].set then
            error("setter for layer '" .. tostring(k) .. "' is not available on this build")
        end
    end
    for k, v in pairs(req) do
        tbl[k].set(v)
    end
    local after = read_all_layers(tbl)
    local unchanged = {}
    for k, v in pairs(req) do
        if after[k] ~= nil and after[k] ~= v then
            unchanged[#unchanged + 1] = k
        end
    end
    table.sort(unchanged)
    local res = { system = sys, layers = after }
    if #unchanged > 0 then
        local hint = sys == "SNES" and " (in BizHawk 2.11, only the BSNES core implements snes.setlayer_*; BSNESv115+ and Snes9x ignore it)" or ""
        res.warning = "Layer(s) did not change: " .. table.concat(unchanged, ", ") .. hint
    end
    return res
end

-- ── ROM loading ─────────────────────────────────────────────────────────────

local function cmd_load_rom(p)
    if not CAPS.openrom then error("client.openrom not available on this build") end
    local path = assert(p.path, "path required")
    local was_paused = is_paused()
    clear_all_breakpoints()
    clear_all_mem_states()
    mem_snapshots = {}
    client.openrom(path)
    if was_paused and CAPS.pause then do_pause() end
    local paused = nil
    if CAPS.ispaused then paused = client.ispaused() == true end
    return {
        system_id  = CAPS.getsystemid and emu.getsystemid() or nil,
        rom_name   = CAPS.gameinfo_getromname and gameinfo.getromname() or nil,
        framecount = CAPS.framecount and emu.framecount() or nil,
        paused     = paused,
    }
end

-- ── Conditional stepping ────────────────────────────────────────────────────

local function eval_wait_op(op, cur, initial, value, mask)
    if op == "changed" then
        return cur ~= initial
    elseif op == "bit_set" then
        local m = (mask ~= nil) and mask or value
        if m == nil then error("wait_for op 'bit_set' requires mask or value") end
        return (cur & m) == m
    elseif op == "bit_clear" then
        local m = (mask ~= nil) and mask or value
        if m == nil then error("wait_for op 'bit_clear' requires mask or value") end
        return (cur & m) == 0
    elseif op == "eq" or op == "ne" or op == "gt" or op == "lt" or op == "gte" or op == "lte" then
        if value == nil then error("wait_for op '" .. op .. "' requires value") end
        if mask ~= nil then
            cur = cur & mask
            value = value & mask
        end
        if     op == "eq"  then return cur == value
        elseif op == "ne"  then return cur ~= value
        elseif op == "gt"  then return cur > value
        elseif op == "lt"  then return cur < value
        elseif op == "gte" then return cur >= value
        else                    return cur <= value end
    else
        error("unknown wait_for op: " .. tostring(op))
    end
end

local function cmd_wait_for(p)
    if not CAPS.frameadvance then error("emu.frameadvance not available") end
    if p.address == nil then error("address required") end
    if p.op == nil then error("op required") end
    local max_frames = p.max_frames
    if type(max_frames) ~= "number" or max_frames < 1 or max_frames > 36000 then
        error("max_frames must be a number in 1..36000")
    end
    local poll = p.poll_interval or 1
    if type(poll) ~= "number" or poll < 1 or poll > 60 then
        error("poll_interval must be a number in 1..60")
    end
    if p.hold_buttons ~= nil then
        if not CAPS.joypad_set then error("joypad.set not available") end
        if type(p.hold_buttons) ~= "table" then error("hold_buttons must be a table") end
    end

    local width = p.width or "u8"
    local initial = read_memory_widthed(p.domain, p.address, width)

    if p.op ~= "changed" and eval_wait_op(p.op, initial, initial, p.value, p.mask) then
        return {
            matched        = true,
            reason         = "condition",
            value          = initial,
            initial_value  = initial,
            frames_elapsed = 0,
            frame          = CAPS.framecount and emu.framecount() or nil,
        }
    end

    local was_paused = is_paused()
    bp_paused_during_step = false
    if was_paused and CAPS.unpause then do_unpause() end
    local ok, res = pcall(function()
        local last_val = initial
        for f = 1, max_frames do
            if p.hold_buttons then
                joypad.set(p.hold_buttons, p.player or 1)
            end
            bp_paused_during_step = false
            emu.frameadvance()
            if bp_paused_during_step then
                last_val = read_memory_widthed(p.domain, p.address, width)
                return {
                    matched        = false,
                    reason         = "breakpoint",
                    value          = last_val,
                    initial_value  = initial,
                    frames_elapsed = f,
                    frame          = CAPS.framecount and emu.framecount() or nil,
                }
            end
            if (f % poll == 0) or (f == max_frames) then
                last_val = read_memory_widthed(p.domain, p.address, width)
                if eval_wait_op(p.op, last_val, initial, p.value, p.mask) then
                    return {
                        matched        = true,
                        reason         = "condition",
                        value          = last_val,
                        initial_value  = initial,
                        frames_elapsed = f,
                        frame          = CAPS.framecount and emu.framecount() or nil,
                    }
                end
            end
        end
        return {
            matched        = false,
            reason         = "timeout",
            value          = last_val,
            initial_value  = initial,
            frames_elapsed = max_frames,
            frame          = CAPS.framecount and emu.framecount() or nil,
        }
    end)
    if was_paused and CAPS.pause then do_pause() end
    if not ok then error(res, 0) end
    return res
end

-- ── Speed ───────────────────────────────────────────────────────────────────

local function cmd_get_speed(p)
    local turbo = nil
    if CAPS.isturbo then turbo = client.isturbo() == true end
    local fps = nil
    if CAPS.get_approx_framerate then fps = client.get_approx_framerate() end
    return { isturbo = turbo, approx_framerate = fps }
end

local function cmd_set_speed(p)
    if p.percent == nil and p.frameskip == nil then
        error("percent or frameskip required")
    end
    local pct = nil
    if p.percent ~= nil then
        if not CAPS.speedmode then error("client.speedmode not available") end
        if type(p.percent) ~= "number" or p.percent ~= p.percent then
            error("percent must be a number")
        end
        pct = math.floor(p.percent)
        if pct < 1 then pct = 1 elseif pct > 6400 then pct = 6400 end
    end
    local fs = nil
    if p.frameskip ~= nil then
        if not CAPS.frameskip then error("client.frameskip not available") end
        if type(p.frameskip) ~= "number" or p.frameskip ~= p.frameskip then
            error("frameskip must be a number")
        end
        fs = math.floor(p.frameskip)
        if fs < 0 then fs = 0 elseif fs > 60 then fs = 60 end
    end
    if pct ~= nil then client.speedmode(pct) end
    if fs ~= nil then client.frameskip(fs) end
    return { percent = pct, frameskip = fs }
end

-- ── Movies ──────────────────────────────────────────────────────────────────

local function cmd_movie_status(p)
    local loaded = false
    if CAPS.movie_isloaded then loaded = movie.isloaded() == true end
    if not loaded then return { loaded = false } end
    local ro = nil
    if CAPS.movie_getreadonly then ro = movie.getreadonly() == true end
    return {
        loaded         = true,
        filename       = CAPS.movie_filename and movie.filename() or nil,
        mode           = CAPS.movie_mode and movie.mode() or nil,
        length         = CAPS.movie_length and movie.length() or nil,
        rerecord_count = CAPS.movie_rerecords and movie.getrerecordcount() or nil,
        fps            = CAPS.movie_fps and movie.getfps() or nil,
        read_only      = ro,
    }
end

local function cmd_movie_play(p)
    if not CAPS.movie_play then error("movie.play_from_start not available") end
    local path = assert(p.path, "path required")
    movie.play_from_start(path)
    return cmd_movie_status(p)
end

local function cmd_movie_stop(p)
    if not CAPS.movie_stop then error("movie.stop not available") end
    local save_changes = false
    if p.save_changes == true then save_changes = true end
    movie.stop(save_changes)
    return { stopped = true, save_changes = save_changes }
end

local function cmd_movie_save(p)
    if not CAPS.movie_save then error("movie.save not available") end
    local filename = nil
    if p.filename ~= nil and p.filename ~= "" then
        filename = p.filename
        movie.save(filename)
    else
        movie.save()
        if CAPS.movie_filename then filename = movie.filename() end
    end
    return { saved = true, filename = filename }
end

local function cmd_movie_set_readonly(p)
    if not CAPS.movie_setreadonly then error("movie.setreadonly not available") end
    if type(p.read_only) ~= "boolean" then error("read_only boolean required") end
    movie.setreadonly(p.read_only)
    return { read_only = p.read_only }
end

local function cmd_movie_get_input(p)
    if not CAPS.movie_getinput then error("movie.getinput not available") end
    local frame = assert(p.frame, "frame required")
    local raw
    if p.controller ~= nil then
        raw = movie.getinput(frame, p.controller)
    else
        raw = movie.getinput(frame)
    end
    local input = {}
    if type(raw) == "table" then
        for k, v in pairs(raw) do
            local tv = type(v)
            if tv == "boolean" or tv == "number" then
                input[k] = v
            end
        end
    end
    local mnemonic = nil
    if CAPS.movie_getmnemonic then
        local ok, m = pcall(movie.getinputasmnemonic, frame)
        if ok then mnemonic = m end
    end
    return { frame = frame, input = input, mnemonic = mnemonic }
end

-- ── Dispatch table ──────────────────────────────────────────────────────────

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
    search_memory        = cmd_search_memory,
    scan_pattern         = cmd_scan_pattern,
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
    get_registers        = cmd_get_registers,
    set_register         = cmd_set_register,
    disassemble          = cmd_disassemble,
    add_breakpoint       = cmd_add_breakpoint,
    remove_breakpoint    = cmd_remove_breakpoint,
    list_breakpoints     = cmd_list_breakpoints,
    get_breakpoint_hits  = cmd_get_breakpoint_hits,
    snapshot_save        = cmd_snapshot_save,
    snapshot_diff        = cmd_snapshot_diff,
    snapshot_list        = cmd_snapshot_list,
    snapshot_delete      = cmd_snapshot_delete,
    mem_state_save       = cmd_mem_state_save,
    mem_state_load       = cmd_mem_state_load,
    mem_state_list       = cmd_mem_state_list,
    mem_state_delete     = cmd_mem_state_delete,
    layers_get           = cmd_layers_get,
    layers_set           = cmd_layers_set,
    load_rom             = cmd_load_rom,
    wait_for             = cmd_wait_for,
    get_speed            = cmd_get_speed,
    set_speed            = cmd_set_speed,
    movie_status         = cmd_movie_status,
    movie_play           = cmd_movie_play,
    movie_stop           = cmd_movie_stop,
    movie_save           = cmd_movie_save,
    movie_set_readonly   = cmd_movie_set_readonly,
    movie_get_input      = cmd_movie_get_input,
}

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
        clear_all_breakpoints()
        clear_all_mem_states()
        mem_snapshots = {}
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
