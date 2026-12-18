-- modules/search.lua: memory value search and masked byte-pattern scanning.

return function(ctx, handlers)
    local CAPS              = ctx.CAPS
    local in_domain         = ctx.in_domain
    local bulk_read_bytes   = ctx.bulk_read_bytes
    local width_meta        = ctx.width_meta
    local read_at_width     = ctx.read_at_width
    local SEARCH_BULK_CAP   = ctx.SEARCH_BULK_CAP
    local SEARCH_LOOP_CAP   = ctx.SEARCH_LOOP_CAP
    local SEARCH_RESULT_MAX = ctx.SEARCH_RESULT_MAX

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

    handlers.search_memory = cmd_search_memory
    handlers.scan_pattern  = cmd_scan_pattern
end
