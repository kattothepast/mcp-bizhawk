import fs from "node:fs";
import type { Tool } from "@modelcontextprotocol/server";
import {
  ok,
  VALID_BUTTONS,
  type ContentBlock,
  type ToolContext,
  type ToolResult,
} from "./shared.js";

export const INPUT_TOOLS: Tool[] = [
  {
    name: "bizhawk_press_buttons",
    description:
      "PURPOSE: Set the joypad button state for one player for EXACTLY the next emulated frame. " +
      "USAGE: One-frame poke only — sets joypad state for the very next frame BizHawk processes, then reverts to unpressed (or whatever a human user is holding). " +
      "For button holds, multi-frame inputs, or waits, use bizhawk_play_input_sequence or bizhawk_wait_for (with `hold_buttons`) and pass `fast: true`. Do NOT call this in a loop with bizhawk_frame_advance, and do NOT call it once before bizhawk_frame_advance(count=N) expecting the button to stay held (only frame 1 sees the input). " +
      "BEHAVIOR: Modifies emulator input state for the next frame poll only — no other side effects. Returns an error if the loaded core doesn't expose joypad.set. Button names that aren't valid for the active core are silently ignored by BizHawk (no error). " +
      "RETURNS: Single line 'Set joypad N: BUTTON+BUTTON+...' or '... (all released)' if nothing was pressed. " +
      `\n\nButton names vary per system. Common names across cores: ${VALID_BUTTONS.join(", ")}. Use whatever names the active core understands — if unsure, try a name and check BizHawk's input display, or use bizhawk_get_info to confirm joypad_set is available.`,
    inputSchema: {
      type: "object",
      required: ["buttons"],
      properties: {
        buttons: {
          type: "object",
          description: "Map of button name (string, case-sensitive per the active core) → pressed (boolean: true=pressed, false=released). Example: {\"A\": true, \"Up\": true} presses A and Up while leaving everything else released. Names not recognized by the active core are silently ignored.",
          additionalProperties: { type: "boolean" },
        },
        player: {
          type: "integer",
          minimum: 1,
          default: 1,
          description: "Player number (1-based). Default 1. For multi-controller cores (e.g. N64 with 4 controllers) pass 2/3/4 to address other players.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_press_buttons_multi",
    description:
      "PURPOSE: Set joypad input for MULTIPLE controllers at once, all applied to the SAME next emulated frame. " +
      "USAGE: Use for 2+ player games where controllers must act on the same frame — fighting, racing, co-op (e.g. P1 presses A while P2 presses Right on the very same frame). This is the ONLY way to get simultaneous multi-controller input: calling bizhawk_press_buttons twice in a row lands the two presses on DIFFERENT frames, because each bridge command is followed by exactly one frame advance. For a single controller use bizhawk_press_buttons; for long scripted single-controller runs use bizhawk_play_input_sequence. " +
      "Like bizhawk_press_buttons, this is a ONE-FRAME poke only (do NOT call it once then frame_advance(count=N) — only the first frame sees the input). For multi-frame holds or waits, use bizhawk_play_input_sequence or bizhawk_wait_for with `fast: true` instead of looping single-frame calls. " +
      "BEHAVIOR: Calls joypad.set once per listed controller before the next frame advance, so they all take effect together. For each listed player, anything not in its `buttons` map is released; players you omit entirely are left to whatever the human is holding (usually nothing). Returns an error if the loaded core doesn't expose joypad.set. Button names not valid for the active core are silently ignored by BizHawk. " +
      "RETURNS: Single line e.g. 'Set 2 controller(s) for next frame — P1: A+Right; P2: B'. " +
      `\n\nButton names vary per system. Common names across cores: ${VALID_BUTTONS.join(", ")}.`,
    inputSchema: {
      type: "object",
      required: ["players"],
      properties: {
        players: {
          type: "array",
          minItems: 1,
          description: "One entry per controller to drive this frame. Each entry sets that player's full input for the upcoming frame; list every controller that must act simultaneously.",
          items: {
            type: "object",
            required: ["player", "buttons"],
            additionalProperties: false,
            properties: {
              player: { type: "integer", minimum: 1, description: "Player number (1-based): 1, 2, 3, 4 … Maps to the controller port on multi-controller cores (SNES multitap, N64, Genesis)." },
              buttons: {
                type: "object",
                additionalProperties: { type: "boolean" },
                description: "Map of button name → pressed (boolean). Same semantics as bizhawk_press_buttons.buttons. Empty object = no input for this player on this frame.",
              },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_play_input_sequence",
    description:
      "PURPOSE: Play a pre-built sequence of per-frame joypad inputs back-to-back, advancing one frame per element, ENTIRELY SERVER-SIDE in a single bridge round-trip. Optionally captures screenshots AND labeled memory reads at fixed frame intervals during the play, and optionally aborts play early when a specified memory address changes. All observations come back inline so the agent sees the full trajectory + game state in one tool response. " +
      "USAGE: Use for any button hold or multi-frame input sequence (preferred over repeated single-frame calls). ONE bridge round-trip ships N frames instead of 2N round-trips. Pass `fast: true` when you don't need real-time 60fps pacing. For sequences over ~200 frames, CHUNK. " +
      "FOR AGENT-DRIVEN PLAY: combine `observe_memory` and `stop_on_memory_change` to track state and stop the moment a condition changes (e.g. walk right for up to 200 frames, stopping when room ID changes). Add `screenshot_every` only when you actually need periodic visual confirmation — omit it by default to save time and tokens. " +
      "BEHAVIOR: For each `frames` element, calls joypad.set with that frame's buttons then emu.frameadvance. The bridge's main poll loop is BLOCKED for the duration of the call (no other RPCs, no heartbeat) until the sequence finishes or fails. With `screenshot_every`, each captured screenshot adds ~1 frame of wall-clock. With `observe_memory`, each observation also reads the listed memory addresses at the same frame the screenshot was taken — values come back labeled by `name` in each observation's `memory` field. With `stop_on_memory_change`, the bridge records the listed address's value before the first frame, re-reads it after each frame, and aborts the sequence the moment it changes (a final observation is captured at the stop frame regardless of cadence). Returns an error if joypad.set / emu.frameadvance / client.screenshot is missing when needed, if any `observe_memory` entry references an unknown domain, if any `width` isn't 'u8' / 'u16' / 'u32', or if any address is out of range. " +
      "RETURNS: A text summary ('Played N frames. Final framecount: M. Stopped early: yes/no [reason]. Captured K observations with their memory values') followed by K inline image content blocks (one per observation, in frame order). Each observation in the text summary includes its frame_offset and labeled memory values so the agent can correlate the visible screenshot with the game state at that exact frame.",
    inputSchema: {
      type: "object",
      required: ["frames"],
      properties: {
        frames: {
          type: "array",
          description:
            "Array of per-frame input objects. Each element describes ONE emulated frame: " +
            "`{\"buttons\": {\"Right\": true, ...}, \"player\": 1}`. Empty `buttons` (or empty object) = no input on that frame. " +
            "`player` defaults to 1 if omitted. Array order = frame playback order. " +
            "Chunk longer sequences across multiple calls (≤200 frames each is a reasonable upper bound) to keep the bridge responsive.",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              buttons: {
                type: "object",
                description: "Map of button name → pressed (boolean). Same semantics as bizhawk_press_buttons.buttons. Omit or empty = no input on this frame.",
                additionalProperties: { type: "boolean" },
              },
              player: {
                type: "integer",
                minimum: 1,
                default: 1,
                description: "Player number (1-based). Default 1.",
              },
            },
          },
        },
        screenshot_every: {
          type: "integer",
          minimum: 1,
          description:
            "Optional. If set, capture a PNG screenshot every N frames during playback (and one extra at the final frame regardless of remainder). Omit unless visual confirmation is actually needed — each screenshot adds ~1 wall-clock frame and inline image payload. If `observe_memory` is also set, screenshots and memory reads happen at the same observation points.",
        },
        screenshot_dir: {
          type: "string",
          description:
            "Optional. Directory to write screenshot PNGs into when `screenshot_every` is set. Default: C:/temp. Must exist and be writable. Files are named `<prefix>-NNNN.png` where NNNN is the frame offset within the batch (zero-padded to 4 digits).",
        },
        screenshot_prefix: {
          type: "string",
          description:
            "Optional. Filename prefix for screenshots when `screenshot_every` is set. Default: 'obs'.",
        },
        observe_memory: {
          type: "array",
          description:
            "Optional. List of memory reads to perform at each observation point (alongside screenshots if `screenshot_every` is also set). Each result lands in the observation's `memory` field keyed by `name`. " +
            "Use this to track game-state values per observation — e.g. on Super Metroid, track HP/X/Y/room-ID at each screenshot so you see how state changes across the play batch.",
          items: {
            type: "object",
            required: ["name", "address", "width"],
            additionalProperties: false,
            properties: {
              name: {
                type: "string",
                description: "Label for this reading in the output observation. Choose something semantic (e.g. 'hp', 'samus_x', 'room').",
              },
              domain: {
                type: "string",
                description: "Optional case-sensitive memory domain. Omit to use BizHawk's currently selected domain. Same semantics as the standalone read tools.",
              },
              address: {
                type: "integer",
                minimum: 0,
                description: "Byte offset within the chosen memory domain (0-based per-domain).",
              },
              width: {
                type: "string",
                enum: ["u8", "u16", "u32"],
                description: "Read width. 'u16'/'u32' are little-endian (BizHawk's default). For big-endian reads, use width 'u8' multiple times and reassemble client-side (rare).",
              },
            },
          },
        },
        stop_on_memory_change: {
          type: "object",
          description:
            "Optional. If set, the bridge reads the specified memory value before the first frame, re-reads it after every frame, and ABORTS the play sequence the moment it changes. The result will have `stopped_early: true` and `stop_reason: 'memory_changed'`. A final observation is captured at the stop frame even if it's not on the normal cadence. " +
            "Killer use case: watch the room ID — Samus walks through a door, room ID changes, play stops at the exact frame of the transition.",
          required: ["address", "width"],
          additionalProperties: false,
          properties: {
            domain: {
              type: "string",
              description: "Optional case-sensitive memory domain. Same semantics as observe_memory[].domain.",
            },
            address: {
              type: "integer",
              minimum: 0,
              description: "Byte offset within the chosen memory domain to monitor.",
            },
            width: {
              type: "string",
              enum: ["u8", "u16", "u32"],
              description: "Read width for the monitored value. Must match the underlying field's actual width (a u8 watch on a u16 field will only trigger on low-byte changes).",
            },
          },
        },
        fast: {
          type: "boolean",
          default: false,
          description: "Optional. Temporarily disable the frame-rate limiter (emu.limitframerate(false)) for this playback call and restore it on return/error (no-op if already unthrottled via bizhawk_speed).",
        },
      },
      additionalProperties: false,
    },
  },
];

export async function handleInputTool(
  name: string,
  p: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const { bh } = ctx;

  switch (name) {
    case "bizhawk_press_buttons": {
      await bh.call("press_buttons", { buttons: p.buttons, player: p.player ?? 1 });
      const pressed = Object.entries(p.buttons as Record<string, boolean>)
        .filter(([, v]) => v).map(([k]) => k);
      return ok(`Set joypad ${p.player ?? 1}: ${pressed.length ? pressed.join("+") : "(all released)"}`);
    }

    case "bizhawk_press_buttons_multi": {
      const players = p.players as Array<{ player: number; buttons: Record<string, boolean> }>;
      await bh.call("press_buttons_multi", { players });
      const summary = players.map((e) => {
        const pressed = Object.entries(e.buttons ?? {}).filter(([, v]) => v).map(([k]) => k);
        return `P${e.player}: ${pressed.length ? pressed.join("+") : "(none)"}`;
      }).join("; ");
      return ok(`Set ${players.length} controller(s) for next frame — ${summary}`);
    }

    case "bizhawk_play_input_sequence": {
      const params: Record<string, unknown> = { frames: p.frames };
      if (p.screenshot_every       !== undefined) params.screenshot_every       = p.screenshot_every;
      if (p.screenshot_dir         !== undefined) params.screenshot_dir         = p.screenshot_dir;
      if (p.screenshot_prefix      !== undefined) params.screenshot_prefix      = p.screenshot_prefix;
      if (p.observe_memory         !== undefined) params.observe_memory         = p.observe_memory;
      if (p.stop_on_memory_change  !== undefined) params.stop_on_memory_change  = p.stop_on_memory_change;
      if (p.fast === true)                        params.fast                   = true;
      const r = await bh.call<{
        played: number;
        final_framecount?: number;
        stopped_early?: boolean;
        stop_reason?: string;
        observations?: {
          frame_offset: number;
          path?: string;
          memory?: Record<string, number>;
        }[];
      }>("play_input_sequence", params);

      const obs = Array.isArray(r.observations) ? r.observations : [];
      const lines = [
        `Played ${r.played} frames. Final framecount: ${r.final_framecount ?? "(unavailable)"}.`,
      ];
      if (r.stopped_early) {
        lines.push(`Stopped early — reason: ${r.stop_reason ?? "(unspecified)"}.`);
      }
      lines.push(`Captured ${obs.length} observation${obs.length === 1 ? "" : "s"}.`);
      // Per-observation lines so the agent can correlate inline images with state
      for (let i = 0; i < obs.length; i++) {
        const o = obs[i];
        const memStr = o.memory
          ? ` memory={${Object.entries(o.memory).map(([k, v]) => `${k}=${v}`).join(", ")}}`
          : "";
        const imgStr = o.path ? ` (image ${i + 1})` : "";
        lines.push(`  obs[${i}] frame_offset=${o.frame_offset}${memStr}${imgStr}`);
      }

      // Build the multi-content response: text summary + per-observation
      // inline image blocks. We read each PNG from disk (Lua wrote it),
      // base64-encode for MCP transport.
      const content: ContentBlock[] = [
        { type: "text", text: lines.join("\n") },
      ];
      for (const o of obs) {
        if (!o.path) continue;
        try {
          const bytes = fs.readFileSync(o.path);
          content.push({
            type: "image",
            data: bytes.toString("base64"),
            mimeType: "image/png",
          });
        } catch (err) {
          content.push({
            type: "text",
            text: `(failed to read observation at frame ${o.frame_offset} from ${o.path}: ${(err as Error).message})`,
          });
        }
      }
      return { content };
    }

    default:
      return null;
  }
}
