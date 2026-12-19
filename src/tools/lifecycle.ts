import fs from "node:fs";
import path from "node:path";
import type { Tool } from "@modelcontextprotocol/server";
import type { LauncherStatus } from "../launcher.js";
import {
  DEFAULT_LUA_PATH,
  ok,
  type ToolContext,
  type ToolResult,
} from "./shared.js";

function sameRomPath(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === "win32"
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

export const LIFECYCLE_TOOLS: Tool[] = [
  {
    name: "bizhawk_mem_state",
    description:
      "Manage fast in-memory BizHawk savestates (save, load, list, delete) for rapid rollback and branching without touching disk. Up to 16 named states are retained in RAM; saving an existing name overwrites it. States are cleared on ROM load or Lua script reload.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["save", "load", "list", "delete"], description: "Operation to perform." },
        name: { type: "string", description: "State name. Optional for 'save' (defaults to 'state-N'); required for 'load' and single 'delete'." },
        all: { type: "boolean", description: "For 'delete'. Set true to delete all in-memory states." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_layers",
    description:
      "Get or toggle PPU/graphics layers on SNES (bg1-bg4, obj1-obj4; requires the BSNES core in BizHawk 2.11 as BSNESv115+ and Snes9x ignore setlayer) or NES (background, sprites) for visual debugging. Other systems return an error listing supported systems.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "set"], description: "'get' returns all layer states; 'set' toggles specified layers." },
        layers: {
          type: "object",
          additionalProperties: { type: "boolean" },
          description: "For 'set'. Map of layer name to boolean visibility (e.g. { bg1: false, obj1: true }).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_load_rom",
    description:
      "Load a ROM file into the running BizHawk instance. Clears active breakpoints, memory snapshots, and in-memory savestates from the previous ROM, preserves paused state, and returns the new system ID, ROM name, framecount, and paused flag.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute path to the ROM file to open." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_close_rom",
    description:
      "Close the currently loaded ROM and clear active breakpoints, snapshots, and in-memory savestates.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_launch",
    description:
      "Start, stop, restart, or check status of a managed EmuHawk (BizHawk) subprocess pointed at this MCP server's TCP listener and lua/bridge.lua. Hides the main EmuHawk window at startup by default (pass visible: true or set BIZHAWK_VISIBLE=1 to show it). For action 'start', pass reuse: true to return an already-running instance for the same ROM without restarting. Supports optional per-system core overrides (generates a full temporary BizHawk config so EmuHawk does not hang on partial JSON), an optional .bk2 movie via --movie=, and an executable override.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "stop", "restart", "status"], description: "Lifecycle operation to perform." },
        rom: { type: "string", description: "Path to the ROM file to launch. Required for 'start' and 'restart'." },
        cores: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional map of system ID to preferred core name (e.g. { SNES: 'BSNES' }).",
        },
        movie: { type: "string", description: "Optional path to a .bk2 movie file passed via --movie=." },
        exe: { type: "string", description: "Optional override path to EmuHawk.exe." },
        mute: { type: "boolean", description: "Disable emulator sound output in the generated config (defaults to BIZHAWK_MUTE env var when omitted)." },
        unthrottled: { type: "boolean", description: "Start with Config.Unthrottled=true in the generated config so multi-frame runs execute at full CPU speed (defaults to BIZHAWK_UNTHROTTLED env var when omitted)." },
        visible: { type: "boolean", description: "Show the EmuHawk main window instead of hiding it at startup (defaults to BIZHAWK_VISIBLE env var when omitted; hidden by default)." },
        reuse: { type: "boolean", default: false, description: "For 'start'. When true and a managed EmuHawk instance is already running with the same ROM path, reuse it and return { ...status, reused: true } instead of launching a new process. Errors if a different ROM is running." },
        wait_ready: { type: "boolean", default: false, description: "For 'start'/'restart'. Poll the bridge with ping until ready before returning." },
        timeout_ms: { type: "integer", minimum: 1000, maximum: 120000, default: 20000, description: "For 'wait_ready'. Max milliseconds to wait for bridge readiness (default 20000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_movie",
    description:
      "Inspect and control BizHawk TAS movies (.bk2): status, play, stop, save, set_readonly, and get_input. Note: BizHawk 2.11 Lua has no movie.record(); start recording via CLI (--movie= in bizhawk_launch), the BizHawk UI, or set_readonly(false) on a loaded movie.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["status", "play", "stop", "save", "set_readonly", "get_input"],
          description: "Movie operation to perform.",
        },
        path: { type: "string", description: "For 'play'. Path to the .bk2 movie file (checked locally before calling BizHawk)." },
        save_changes: { type: "boolean", description: "For 'stop'. Whether to save changes before closing the movie." },
        filename: { type: "string", description: "For 'save'. Optional output filename; omit to save in place." },
        read_only: { type: "boolean", description: "For 'set_readonly'. Required boolean (true = playback/read-only, false = read+write)." },
        frame: { type: "integer", minimum: 0, description: "For 'get_input'. Required 0-based frame index." },
        controller: { type: "integer", minimum: 1, description: "For 'get_input'. Optional 1-based controller index." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_speed",
    description:
      "Get or set BizHawk emulation speed, frameskip, and unthrottled mode. 'get' returns turbo status, approximate framerate, and the last percent/frameskip/unthrottled values set via this bridge; 'set' applies percent (1..6400 via client.speedmode), frameskip (0..60 via client.frameskip), and/or unthrottled (boolean via emu.limitframerate) — at least one is required. For one-off fast stepping without toggling back, pass fast: true on bizhawk_frame_advance, bizhawk_play_input_sequence, or bizhawk_wait_for.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["get", "set"], description: "'get' queries speed status; 'set' updates percent, frameskip, and/or unthrottled." },
        percent: { type: "integer", minimum: 1, maximum: 6400, description: "For 'set'. Target emulation speed percentage (1..6400)." },
        frameskip: { type: "integer", minimum: 0, maximum: 60, description: "For 'set'. Frameskip count (0..60)." },
        unthrottled: { type: "boolean", description: "For 'set'. True disables the frame-rate limiter (emu.limitframerate(false)) to run at full CPU speed; false re-enables it." },
      },
      additionalProperties: false,
    },
  },
];

export async function handleLifecycleTool(
  name: string,
  p: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const { bh, opts } = ctx;

  switch (name) {
    case "bizhawk_mem_state": {
      if (p.action === "save") {
        const params: Record<string, unknown> = {};
        if (typeof p.name === "string" && p.name.length > 0) params.name = p.name;
        const r = await bh.call<{ name: string; frame?: number }>("mem_state_save", params);
        return ok(JSON.stringify(r));
      }
      if (p.action === "load") {
        if (typeof p.name !== "string" || p.name.length === 0) {
          throw new Error("bizhawk_mem_state(action='load') requires 'name'");
        }
        const r = await bh.call<{ name: string; frame?: number }>("mem_state_load", { name: p.name });
        return ok(JSON.stringify(r));
      }
      if (p.action === "list") {
        const r = await bh.call<{ states?: Array<{ name: string; frame?: number }> }>("mem_state_list");
        return ok(JSON.stringify({ states: Array.isArray(r.states) ? r.states : [] }));
      }
      if (p.action === "delete") {
        if (p.all !== true && (typeof p.name !== "string" || p.name.length === 0)) {
          throw new Error("bizhawk_mem_state(action='delete') requires 'name' or 'all: true'");
        }
        const params: Record<string, unknown> = p.all === true ? { all: true } : { name: p.name };
        const r = await bh.call<{ deleted?: string[]; remaining?: number }>("mem_state_delete", params);
        return ok(JSON.stringify({
          deleted: Array.isArray(r.deleted) ? r.deleted : [],
          remaining: r.remaining ?? 0,
        }));
      }
      throw new Error(`bizhawk_mem_state requires action save, load, list, or delete (got ${String(p.action)})`);
    }

    case "bizhawk_layers": {
      if (p.action === "get") {
        const r = await bh.call<{ system: string; layers: Record<string, boolean> }>("layers_get");
        return ok(JSON.stringify(r));
      }
      if (p.action === "set") {
        if (!p.layers || typeof p.layers !== "object" || Array.isArray(p.layers)) {
          throw new Error("bizhawk_layers(action='set') requires 'layers' object mapping layer names to booleans");
        }
        const entries = Object.entries(p.layers as Record<string, unknown>);
        if (entries.length === 0) {
          throw new Error("bizhawk_layers(action='set') requires at least one layer entry");
        }
        for (const [k, v] of entries) {
          if (typeof v !== "boolean") {
            throw new Error(`bizhawk_layers(action='set'): layer '${k}' value must be a boolean`);
          }
        }
        const r = await bh.call<{ system: string; layers: Record<string, boolean> }>("layers_set", { layers: p.layers });
        return ok(JSON.stringify(r));
      }
      throw new Error(`bizhawk_layers requires action get or set (got ${String(p.action)})`);
    }

    case "bizhawk_load_rom": {
      if (typeof p.path !== "string" || p.path.length === 0) {
        throw new Error("bizhawk_load_rom requires a non-empty 'path'");
      }
      if (!fs.existsSync(p.path)) {
        throw new Error(`ROM file not found: ${p.path}`);
      }
      const r = await bh.call<{
        system_id?: string;
        rom_name?: string;
        framecount?: number;
        paused?: boolean;
      }>("load_rom", { path: p.path });
      bh.setSystemId?.(r.system_id ?? null);
      return ok(JSON.stringify(r));
    }

    case "bizhawk_close_rom": {
      const r = await bh.call<{ closed: boolean }>("close_rom");
      bh.setSystemId?.(null);
      return ok(JSON.stringify(r));
    }

    case "bizhawk_launch": {
      const launcher = opts.launcher;
      if (!launcher) {
        throw new Error("bizhawk_launch is unavailable: no launcher configured");
      }
      if (p.action === "status") {
        return ok(JSON.stringify(launcher.status()));
      }
      if (p.action === "stop") {
        return ok(JSON.stringify(await launcher.stop()));
      }
      if (p.action === "start" || p.action === "restart") {
        if (typeof p.rom !== "string" || p.rom.length === 0) {
          throw new Error(`bizhawk_launch(action='${p.action}') requires 'rom'`);
        }
        let addr: { host: string; port: number } | null;
        if (bh.getAddress) {
          addr = bh.getAddress();
          if (!addr) {
            throw new Error("BizHawk TCP server is not listening yet");
          }
        } else {
          addr = {
            host: process.env.BIZHAWK_HOST || "127.0.0.1",
            port: Number(process.env.BIZHAWK_PORT || 8766),
          };
        }
        const launchOpts = {
          rom: p.rom,
          host: addr.host,
          port: addr.port,
          luaPath: opts.luaPath ?? DEFAULT_LUA_PATH,
          ...(p.cores !== undefined ? { cores: p.cores as Record<string, string> } : {}),
          ...(typeof p.movie === "string" && p.movie.length > 0 ? { movie: p.movie } : {}),
          ...(typeof p.exe === "string" && p.exe.length > 0 ? { exe: p.exe } : {}),
          ...(typeof p.mute === "boolean" ? { mute: p.mute } : {}),
          ...(typeof p.unthrottled === "boolean" ? { unthrottled: p.unthrottled } : {}),
          ...(typeof p.visible === "boolean" ? { visible: p.visible } : {}),
        };
        let status: LauncherStatus & { reused?: boolean };
        if (p.action === "start" && p.reuse === true) {
          const current = launcher.status();
          if (current.running) {
            if (current.rom && sameRomPath(current.rom, p.rom)) {
              status = { ...current, reused: true };
            } else {
              throw new Error(
                `Managed EmuHawk is already running with a different ROM (${current.rom ?? "unknown"}). Use bizhawk_load_rom to switch in place, or bizhawk_launch with action: "restart".`,
              );
            }
          } else {
            status = launcher.start(launchOpts);
          }
        } else {
          status = p.action === "start" ? launcher.start(launchOpts) : await launcher.restart(launchOpts);
        }
        if (p.wait_ready === true) {
          const timeoutMs = typeof p.timeout_ms === "number" ? p.timeout_ms : 20000;
          const deadline = Date.now() + timeoutMs;
          while (true) {
            try {
              await bh.call("ping");
              return ok(JSON.stringify({ ...status, ready: true }));
            } catch {
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                if (!status.reused) {
                  await launcher.stop();
                }
                throw new Error(`BizHawk did not become ready within ${timeoutMs}ms`);
              }
              await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
            }
          }
        }
        return ok(JSON.stringify(status));
      }
      throw new Error(`bizhawk_launch requires action start, stop, restart, or status (got ${String(p.action)})`);
    }

    case "bizhawk_movie": {
      if (p.action === "status") {
        const r = await bh.call("movie_status");
        return ok(JSON.stringify(r));
      }
      if (p.action === "play") {
        if (typeof p.path !== "string" || p.path.length === 0) {
          throw new Error("bizhawk_movie(action='play') requires a non-empty 'path'");
        }
        if (!fs.existsSync(p.path)) {
          throw new Error(`Movie file not found: ${p.path}`);
        }
        const r = await bh.call("movie_play", { path: p.path });
        return ok(JSON.stringify(r));
      }
      if (p.action === "stop") {
        const params: Record<string, unknown> = {};
        if (typeof p.save_changes === "boolean") params.save_changes = p.save_changes;
        const r = await bh.call("movie_stop", params);
        return ok(JSON.stringify(r));
      }
      if (p.action === "save") {
        const params: Record<string, unknown> = {};
        if (typeof p.filename === "string" && p.filename.length > 0) params.filename = p.filename;
        const r = await bh.call("movie_save", params);
        return ok(JSON.stringify(r));
      }
      if (p.action === "set_readonly") {
        if (typeof p.read_only !== "boolean") {
          throw new Error("bizhawk_movie(action='set_readonly') requires boolean 'read_only'");
        }
        const r = await bh.call("movie_set_readonly", { read_only: p.read_only });
        return ok(JSON.stringify(r));
      }
      if (p.action === "get_input") {
        if (typeof p.frame !== "number" || !Number.isInteger(p.frame) || p.frame < 0) {
          throw new Error("bizhawk_movie(action='get_input') requires non-negative integer 'frame'");
        }
        const params: Record<string, unknown> = { frame: p.frame };
        if (p.controller !== undefined) {
          if (typeof p.controller !== "number" || !Number.isInteger(p.controller) || p.controller < 1) {
            throw new Error("bizhawk_movie(action='get_input'): 'controller' must be an integer >= 1");
          }
          params.controller = p.controller;
        }
        const r = await bh.call("movie_get_input", params);
        return ok(JSON.stringify(r));
      }
      throw new Error(`bizhawk_movie requires action status, play, stop, save, set_readonly, or get_input (got ${String(p.action)})`);
    }

    case "bizhawk_speed": {
      if (p.action === "get") {
        const r = await bh.call("get_speed");
        return ok(JSON.stringify(r));
      }
      if (p.action === "set") {
        if (p.percent === undefined && p.frameskip === undefined && p.unthrottled === undefined) {
          throw new Error("bizhawk_speed(action='set') requires at least one of 'percent', 'frameskip', or 'unthrottled'");
        }
        const params: Record<string, unknown> = {};
        if (p.percent !== undefined) params.percent = p.percent;
        if (p.frameskip !== undefined) params.frameskip = p.frameskip;
        if (typeof p.unthrottled === "boolean") params.unthrottled = p.unthrottled;
        const r = await bh.call("set_speed", params);
        return ok(JSON.stringify(r));
      }
      throw new Error(`bizhawk_speed requires action get or set (got ${String(p.action)})`);
    }

    default:
      return null;
  }
}
