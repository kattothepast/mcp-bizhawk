-- modules/debug.lua: registers, disassembly, breakpoints, and memory snapshots/diff.

return function(ctx, handlers)
    local CAPS            = ctx.CAPS
    local has             = ctx.has
    local in_domain       = ctx.in_domain
    local bulk_read_bytes = ctx.bulk_read_bytes
    local to_array_1based = ctx.to_array_1based
    local sorted_keys     = ctx.sorted_keys
    local do_pause        = ctx.do_pause
    local SEARCH_BULK_CAP = ctx.SEARCH_BULK_CAP
    local SEARCH_LOOP_CAP = ctx.SEARCH_LOOP_CAP

    -- ── Registers & disassembly ─────────────────────────────────────────────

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

    -- ── Breakpoints ─────────────────────────────────────────────────────────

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
                ctx.set_bp_paused(true)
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

    -- ── Memory snapshots & diff ─────────────────────────────────────────────

    local MAX_SNAPSHOTS = 16
    local mem_snapshots = {}
    local next_snap_id = 1

    local function clear_all_snapshots()
        local deleted = sorted_keys(mem_snapshots)
        mem_snapshots = {}
        return deleted
    end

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
            local deleted = clear_all_snapshots()
            return { deleted = deleted, remaining = 0 }
        end
        local name = assert(p.name, "name required (or set all = true)")
        if not mem_snapshots[name] then
            error("unknown snapshot: " .. tostring(name))
        end
        mem_snapshots[name] = nil
        return { deleted = { name }, remaining = count_snapshots() }
    end

    ctx.clear_all_breakpoints = clear_all_breakpoints
    ctx.clear_all_snapshots   = clear_all_snapshots

    handlers.get_registers       = cmd_get_registers
    handlers.set_register        = cmd_set_register
    handlers.disassemble         = cmd_disassemble
    handlers.add_breakpoint      = cmd_add_breakpoint
    handlers.remove_breakpoint   = cmd_remove_breakpoint
    handlers.list_breakpoints    = cmd_list_breakpoints
    handlers.get_breakpoint_hits = cmd_get_breakpoint_hits
    handlers.snapshot_save       = cmd_snapshot_save
    handlers.snapshot_diff       = cmd_snapshot_diff
    handlers.snapshot_list       = cmd_snapshot_list
    handlers.snapshot_delete     = cmd_snapshot_delete
end
