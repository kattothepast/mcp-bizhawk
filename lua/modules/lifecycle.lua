-- modules/lifecycle.lua: in-memory savestates, SNES/NES layers, ROM load/close, and wait_for.

return function(ctx, handlers)
    local CAPS                = ctx.CAPS
    local sorted_keys         = ctx.sorted_keys
    local is_paused           = ctx.is_paused
    local do_pause            = ctx.do_pause
    local do_unpause          = ctx.do_unpause
    local read_memory_widthed = ctx.read_memory_widthed

    -- ── In-memory savestates ────────────────────────────────────────────────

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

    -- ── SNES / NES layer toggles ────────────────────────────────────────────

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

    -- ── ROM loading / closing ───────────────────────────────────────────────

    local function cmd_load_rom(p)
        if not CAPS.openrom then error("client.openrom not available on this build") end
        local path = assert(p.path, "path required")
        local was_paused = is_paused()
        ctx.clear_all_breakpoints()
        ctx.clear_all_mem_states()
        ctx.clear_all_snapshots()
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

    local function cmd_close_rom(p)
        if not CAPS.closerom then error("client.closerom not available on this build") end
        ctx.clear_all_breakpoints()
        ctx.clear_all_mem_states()
        ctx.clear_all_snapshots()
        client.closerom()
        return { closed = true }
    end

    -- ── Conditional stepping ────────────────────────────────────────────────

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
        ctx.set_bp_paused(false)
        if was_paused and CAPS.unpause then do_unpause() end
        local temp_fast = (p.fast == true) and CAPS.limitframerate and (ctx.speed_state.unthrottled ~= true)
        if temp_fast then emu.limitframerate(false) end
        local ok, res = pcall(function()
            local last_val = initial
            for f = 1, max_frames do
                if p.hold_buttons then
                    joypad.set(p.hold_buttons, p.player or 1)
                end
                ctx.set_bp_paused(false)
                emu.frameadvance()
                if ctx.get_bp_paused() then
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
        if temp_fast then emu.limitframerate(true) end
        if was_paused and CAPS.pause then do_pause() end
        if not ok then error(res, 0) end
        return res
    end

    ctx.clear_all_mem_states = clear_all_mem_states

    handlers.mem_state_save   = cmd_mem_state_save
    handlers.mem_state_load   = cmd_mem_state_load
    handlers.mem_state_list   = cmd_mem_state_list
    handlers.mem_state_delete = cmd_mem_state_delete
    handlers.layers_get       = cmd_layers_get
    handlers.layers_set       = cmd_layers_set
    handlers.load_rom         = cmd_load_rom
    handlers.close_rom        = cmd_close_rom
    handlers.wait_for         = cmd_wait_for
end
