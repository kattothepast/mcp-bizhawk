-- modules/movie.lua: emulation speed controls and BizHawk movie commands.

return function(ctx, handlers)
    local CAPS = ctx.CAPS

    -- ── Speed ───────────────────────────────────────────────────────────────

    local function cmd_get_speed(p)
        local turbo = nil
        if CAPS.isturbo then turbo = client.isturbo() == true end
        local fps = nil
        if CAPS.get_approx_framerate then fps = client.get_approx_framerate() end
        return {
            isturbo = turbo,
            approx_framerate = fps,
            percent = ctx.speed_state.percent,
            frameskip = ctx.speed_state.frameskip,
            unthrottled = ctx.speed_state.unthrottled,
        }
    end

    local function cmd_set_speed(p)
        if p.percent == nil and p.frameskip == nil and p.unthrottled == nil then
            error("percent, frameskip, or unthrottled required")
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
        local unth = nil
        if p.unthrottled ~= nil then
            if not CAPS.limitframerate then error("emu.limitframerate not available") end
            if type(p.unthrottled) ~= "boolean" then
                error("unthrottled must be a boolean")
            end
            unth = p.unthrottled
        end
        if pct ~= nil then
            client.speedmode(pct)
            ctx.speed_state.percent = pct
        end
        if fs ~= nil then
            client.frameskip(fs)
            ctx.speed_state.frameskip = fs
        end
        if unth ~= nil then
            emu.limitframerate(not unth)
            ctx.speed_state.unthrottled = unth
        end
        return { percent = pct, frameskip = fs, unthrottled = unth }
    end

    -- ── Movies ──────────────────────────────────────────────────────────────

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

    handlers.get_speed          = cmd_get_speed
    handlers.set_speed          = cmd_set_speed
    handlers.movie_status       = cmd_movie_status
    handlers.movie_play         = cmd_movie_play
    handlers.movie_stop         = cmd_movie_stop
    handlers.movie_save         = cmd_movie_save
    handlers.movie_set_readonly = cmd_movie_set_readonly
    handlers.movie_get_input    = cmd_movie_get_input
end
