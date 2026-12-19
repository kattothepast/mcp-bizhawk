import type { Tool } from "@modelcontextprotocol/server";
import { buildWaitForParams, WAIT_OPS, WAIT_WIDTHS } from "../wait-for.js";
import {
  ok,
  readInlinePng,
  tempScreenshotPath,
  VALID_BUTTONS,
  type ToolContext,
  type ToolResult,
} from "./shared.js";

export const CORE_TOOLS: Tool[] = [
  // ── Connectivity & introspection ────────────────────────────────────────

  {
    name: "bizhawk_ping",
    description:
      "PURPOSE: Verify that the BizHawk Lua bridge is connected and responding to RPC over the TCP socket. " +
      "USAGE: Call this once at start-of-session before issuing other tool calls; if it succeeds, every other tool will work. " +
      "BEHAVIOR: No side effects — pure liveness probe. Times out after ~10 seconds with a clear error if BizHawk isn't running, isn't pointed at the right host:port, or hasn't loaded lua/bridge.lua via Tools → Lua Console. " +
      "RETURNS: The literal string 'pong' on success.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_get_info",
    description:
      "PURPOSE: Get the loaded ROM's name and hash, current frame count, the list of available memory domains, the active default domain (the one used when 'domain' is omitted on read/write tool calls), and the bridge's capability map (which optional emu/client/savestate/joypad/memory methods this BizHawk build exposes). " +
      "USAGE: Call after bizhawk_ping to learn what system is loaded and which optional features are available; before any memory tool call to confirm the active domain and avoid silent reads from the wrong address space; before pause / unpause / reset / screenshot / save_state to check the corresponding `capabilities.*` flag. " +
      "BEHAVIOR: No side effects — pure read of emulator metadata. Returns 'unavailable' for fields the loaded core doesn't expose (rom_name when no ROM is loaded, framecount on cores without emu.framecount, etc.). " +
      "RETURNS: Multi-line text with ROM, ROM hash, framecount, memory_domains list, active domain, and a list of any missing capabilities for this build.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_list_memory_domains",
    description:
      "PURPOSE: List the memory domains available on the loaded core (e.g. 'WRAM', 'CARTRAM', 'VRAM', 'System Bus' on SNES; 'RAM', 'PPU', 'OAM' on NES). " +
      "USAGE: Call before any memory r/w tool when you don't know the domain layout for the loaded system. The returned names are exactly what to pass as the `domain` parameter on bizhawk_read*/write* tools (case-sensitive). " +
      "BEHAVIOR: No side effects — pure read. Returns an error if the loaded BizHawk core doesn't implement memory.getmemorydomainlist (extremely rare). " +
      "RETURNS: Newline-formatted list of domain names, one per line.",
    inputSchema: { type: "object", properties: {} },
  },

  // ── Emulator control ───────────────────────────────────────────────────

  {
    name: "bizhawk_pause",
    description:
      "PURPOSE: Pause emulation — freeze game-logic clocks and hold the current frame on screen. " +
      "USAGE: Use before a sequence of memory-inspect / write / screenshot calls when you need a stable game state across calls (so the game doesn't advance between your reads). Use bizhawk_unpause to resume; use bizhawk_frame_advance to step single frames without leaving pause. " +
      "BEHAVIOR: Modifies emulator run state. The Lua bridge keeps polling the socket while paused, so all other tool calls (memory r/w, screenshot, save_state, etc.) still work. Returns an error if the loaded core doesn't expose emu.pause — check `capabilities.pause` in bizhawk_get_info first to handle that case gracefully. Calling pause when already paused is a no-op. " +
      "RETURNS: Single line 'Emulation paused'.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_unpause",
    description:
      "PURPOSE: Resume emulation after a pause, returning to normal real-time playback. " +
      "USAGE: Counterpart to bizhawk_pause. Use after a paused inspection sequence is complete. To advance only a few frames without resuming full speed, use bizhawk_frame_advance instead. " +
      "BEHAVIOR: Modifies emulator run state. Returns an error if the loaded core doesn't expose emu.unpause — check `capabilities.unpause` in bizhawk_get_info first. Calling unpause when not paused is a no-op. " +
      "RETURNS: Single line 'Emulation resumed'.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_frame_advance",
    description:
      "PURPOSE: Step emulation by exactly N frames (default 1) and return the new framecount. " +
      "USAGE: One-frame poke (for single-frame inspection) or short no-input step (e.g. letting RAM initialize after bizhawk_reset). Pass `fast: true` for multi-frame steps to unthrottle temporarily. For button holds, scripted inputs, or waiting on a memory/state condition, use bizhawk_play_input_sequence or bizhawk_wait_for with `fast: true` instead of looping bizhawk_press_buttons + bizhawk_frame_advance. For long jumps, prefer bizhawk_mem_state or bizhawk_load_state of a saved state. Works whether emulation is currently paused or running and does NOT change the pause state. " +
      "BEHAVIOR: Advances the game-logic clock by N frames. Each step costs roughly one real frame (~16ms at 60Hz) plus one bridge round-trip unless `fast: true` or unthrottled — so advancing 600 throttled frames takes ~10 seconds wall-clock. Returns an error if the loaded core doesn't expose emu.frameadvance. " +
      "RETURNS: Single line 'Advanced N frame(s). Framecount: NEW_COUNT'.",
    inputSchema: {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1, default: 1, description: "Number of frames to advance (≥1, default 1). Latency scales linearly: ~16ms per frame at 60Hz unless fast: true or unthrottled. New framecount = previous framecount + count." },
        fast: { type: "boolean", default: false, description: "Optional. Temporarily disable the frame-rate limiter (emu.limitframerate(false)) for this call and restore it on return/error (no-op if already unthrottled via bizhawk_speed)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_reset",
    description:
      "PURPOSE: Reset the loaded core — equivalent to a hard reset (power cycle) of the emulated console. " +
      "USAGE: Use to start fresh from boot. To return to a specific known-good point instead of boot, use bizhawk_load_state with a previously saved state file. " +
      "BEHAVIOR: DESTRUCTIVE: RAM contents become indeterminate (typically zeroed), CPU returns to the reset vector, framecount resets to 0, joypad state clears, and any in-progress audio/video state is discarded. The loaded ROM stays loaded — only volatile state is cleared. Unsaved game progress is lost. Returns an error if the loaded core doesn't expose client.reboot_core — check `capabilities.reboot_core` in bizhawk_get_info first. " +
      "RETURNS: Single line 'Core reset'.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_screenshot",
    description:
      "PURPOSE: Capture a PNG screenshot of the current emulator display, save it to disk, and return it inline as an MCP image block. " +
      "USAGE: Use to inspect visible game state. If `path` is omitted, saves to a temporary file under the OS temp directory. Images larger than 1572864 bytes are omitted inline and only the path and reason are returned. " +
      "BEHAVIOR: Overwrites the file at `path` if it exists. Returns an error if the parent directory doesn't exist, the path isn't writable, or the core doesn't expose client.screenshot. " +
      "RETURNS: Text with the saved path (plus an inline image block when the file is readable and within the size cap).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional filesystem path to write the PNG to. Defaults to a unique file under the OS temp directory. Overwritten without prompt if present." },
      },
      additionalProperties: false,
    },
  },

  // ── Save state ─────────────────────────────────────────────────────────

  {
    name: "bizhawk_save_state",
    description:
      "PURPOSE: Save the entire emulator state (RAM, CPU/PPU/APU registers, mapper state, sound chip state, timing) to a file at the given path. " +
      "USAGE: Use as a rollback point before risky writes, to bookmark interesting game states, or to share repro states. The companion bizhawk_load_state can perfectly restore from this file. BizHawk's savestate API is path-based (NOT slot-based like mGBA's). " +
      "BEHAVIOR: DESTRUCTIVE TO TARGET FILE: overwrites the file at `path` if it exists, with no prompt or backup. The state file is bound to the EXACT ROM and BizHawk core version that produced it — loading it on a different ROM or core version usually crashes the core. Returns an error if the parent directory doesn't exist, the path isn't writable, or the core doesn't expose savestate.save. " +
      "RETURNS: Single line 'Saved state to PATH'.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute filesystem path to write the .State file to (extension is convention, not required). Parent directory must exist. File is overwritten without prompt if present." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_load_state",
    description:
      "PURPOSE: Restore the emulator from a previously saved .State file at the given path. " +
      "USAGE: Counterpart to bizhawk_save_state. Use to undo a sequence of writes/inputs (the snapshot/experiment/restore workflow), to jump to a bookmarked game state, or to start each tool-call sequence from a known baseline. To start fresh from console boot instead, use bizhawk_reset. " +
      "BEHAVIOR: DESTRUCTIVE TO LIVE STATE: replaces ALL current emulator state (RAM, registers, mapper, audio, framecount) with the file's contents. Anything not previously snapshotted is lost. The state file MUST come from the same ROM and same BizHawk core version that produced it — loading an incompatible state typically crashes the core. Returns an error if the file doesn't exist, isn't a valid BizHawk state, or the core doesn't expose savestate.load. " +
      "RETURNS: Single line 'Loaded state from PATH'.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute filesystem path to an existing .State file produced by bizhawk_save_state on this same ROM and BizHawk core version. Loading mismatched files typically crashes the core." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_wait_for",
    description:
      "Step frames up to max_frames (optionally holding controller buttons) until a raw memory address or layout field satisfies a condition (eq, ne, gt, lt, gte, lte, changed, bit_set, bit_clear) or a pause_on_hit breakpoint pauses execution. Preserves paused state when done.",
    inputSchema: {
      type: "object",
      required: ["op", "max_frames"],
      properties: {
        address: { type: "integer", minimum: 0, description: "Raw 0-based memory address (mutually exclusive with layout/group/field)." },
        domain: { type: "string", description: "Memory domain for raw address (defaults to active domain)." },
        width: { type: "string", enum: [...WAIT_WIDTHS], default: "u8", description: "Read width for raw address (default u8)." },
        layout: { type: "string", description: "Layout name (requires group and field; mutually exclusive with address)." },
        group: { type: "string", description: "Group name inside the layout." },
        field: { type: "string", description: "Field name inside the group." },
        op: { type: "string", enum: [...WAIT_OPS], description: "Condition operator to evaluate." },
        value: { type: "integer", minimum: 0, maximum: 4294967295, description: "Comparison target (required except for 'changed', or 'bit_set'/'bit_clear' when mask is set)." },
        mask: { type: "integer", minimum: 0, maximum: 4294967295, description: "Optional bitmask applied before comparison (or mask for bit_set/bit_clear)." },
        max_frames: { type: "integer", minimum: 1, maximum: 36000, description: "Maximum frames to advance (1..36000)." },
        poll_interval: { type: "integer", minimum: 1, maximum: 60, default: 1, description: "Evaluate condition every N frames (1..60, default 1)." },
        hold_buttons: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "object", additionalProperties: { type: "boolean" } },
          ],
          description: "Optional buttons to hold each frame (array of button names or { button: boolean } map).",
        },
        player: { type: "integer", minimum: 1, description: "Optional player/controller index (>= 1) for hold_buttons." },
        fast: { type: "boolean", default: false, description: "Optional. Temporarily disable the frame-rate limiter (emu.limitframerate(false)) while waiting and restore it on return/error (no-op if already unthrottled via bizhawk_speed)." },
      },
      additionalProperties: false,
    },
  },
];

export async function handleCoreTool(
  name: string,
  p: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const { bh, layoutsDir } = ctx;

  switch (name) {
    case "bizhawk_ping": {
      const r = await bh.call<string>("ping");
      return ok(r);
    }

    case "bizhawk_get_info": {
      const r = await bh.call<{
        system_id?: string;
        rom_name?: string;
        rom_hash?: string;
        framecount?: number;
        paused?: boolean;
        debug_supported?: boolean;
        bizhawk_version?: string;
        memory_domains?: string[];
        current_memory_domain?: string;
        capabilities?: Record<string, boolean>;
      }>("get_info");
      const lines = [
        `System:     ${r.system_id ?? "(unavailable)"}`,
        `ROM:        ${r.rom_name ?? "(unavailable)"}`,
        `ROM hash:   ${r.rom_hash ?? "(unavailable)"}`,
        `Framecount: ${r.framecount ?? "(unavailable)"}`,
      ];
      if (typeof r.paused === "boolean") {
        lines.push(`Paused:     ${r.paused}`);
      }
      if (r.bizhawk_version) {
        lines.push(`Version:    ${r.bizhawk_version}`);
      }
      if (r.debug_supported === false) {
        const rec =
          r.system_id === "SNES" ? "BSNESv115+" :
          r.system_id === "NES" ? "NesHawk" :
          "a core with debug/register interfaces";
        lines.push(`Note:       Current core lacks debug interfaces (registers/breakpoints/disassembly). Switch ${r.system_id ?? "the system"} to ${rec} to enable debugging.`);
      }
      if (r.memory_domains?.length) {
        lines.push("");
        lines.push(`Memory domains: ${r.memory_domains.join(", ")}`);
        if (r.current_memory_domain) {
          lines.push(`Active domain (used when 'domain' is omitted): ${r.current_memory_domain}`);
        }
      }
      if (r.capabilities) {
        const missing = Object.entries(r.capabilities).filter(([, v]) => !v).map(([k]) => k);
        if (missing.length) {
          lines.push("");
          lines.push(`Missing capabilities on this BizHawk build: ${missing.join(", ")}`);
        }
      }
      return ok(lines.join("\n"));
    }

    case "bizhawk_list_memory_domains": {
      const r = await bh.call<string[]>("list_memory_domains");
      return ok("Memory domains:\n  " + r.join("\n  "));
    }

    case "bizhawk_pause":   await bh.call("pause");   return ok("Emulation paused");
    case "bizhawk_unpause": await bh.call("unpause"); return ok("Emulation resumed");
    case "bizhawk_reset":   await bh.call("reset");   return ok("Core reset");
    case "bizhawk_frame_advance": {
      const params: Record<string, unknown> = { count: p.count ?? 1 };
      if (p.fast === true) params.fast = true;
      const f = await bh.call<number>("frame_advance", params);
      return ok(`Advanced ${p.count ?? 1} frame(s). Framecount: ${f}`);
    }

    case "bizhawk_screenshot": {
      const targetPath = typeof p.path === "string" && p.path.length > 0
        ? p.path
        : tempScreenshotPath();
      const savedPath = await bh.call<string>("screenshot", { path: targetPath });
      const { image, error } = readInlinePng(savedPath);
      if (image) {
        return {
          content: [
            { type: "text", text: `Screenshot saved: ${savedPath}` },
            image,
          ],
        };
      }
      return ok(`Screenshot saved: ${savedPath}\nImage omitted: ${error}`);
    }

    case "bizhawk_save_state": {
      const r = await bh.call<{ path: string }>("save_state", { path: p.path });
      return ok(`Saved state to ${r.path}`);
    }
    case "bizhawk_load_state": {
      const r = await bh.call<{ path: string }>("load_state", { path: p.path });
      return ok(`Loaded state from ${r.path}`);
    }

    case "bizhawk_wait_for": {
      const params = await buildWaitForParams(p, {
        layoutsDir,
        validButtons: VALID_BUTTONS,
        getSystemId: async () => {
          const cached = bh.getSystemId();
          if (cached !== null) return cached;
          const info = await bh.call<{ system_id?: string }>("get_info");
          return info.system_id ?? null;
        },
      });
      const r = await bh.call("wait_for", params as unknown as Record<string, unknown>);
      return ok(JSON.stringify(r));
    }

    default:
      return null;
  }
}
