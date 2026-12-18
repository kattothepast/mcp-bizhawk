import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { formatFieldValue, loadLayouts, resolveLayoutGroup } from "../layouts.js";
import {
  ok,
  readInlinePng,
  tempScreenshotPath,
  type ContentBlock,
  type ToolContext,
  type ToolResult,
} from "./shared.js";

export const LAYOUT_TOOLS: Tool[] = [
  {
    name: "bizhawk_list_layouts",
    description:
      "PURPOSE: List available memory layout files and their group names from the layouts directory (without returning raw addresses). " +
      "USAGE: Call before bizhawk_observe to discover which game layouts and groups exist. Invalid JSON or schema files are reported in `errors` without preventing valid layouts from loading. " +
      "BEHAVIOR: Pure local read of the layouts directory (BIZHAWK_LAYOUTS or package `layouts/`). Does not talk to BizHawk. " +
      "RETURNS: JSON object `{ layouts: [{ name, system, groups }], errors: [{ file, message }] }`.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bizhawk_observe",
    description:
      "PURPOSE: Read all fields in one named group of a memory layout in a single bridge round-trip, optionally attaching one native-resolution screenshot. " +
      "USAGE: Prefer this over calling bizhawk_read8/16/32 repeatedly when a layout exists for the game. Addresses are resolved from the layout file on disk and are not echoed back in the response. " +
      "BEHAVIOR: Pure read of emulator memory (plus a temporary PNG file when `screenshot: true`). Validates layout/group locally and checks `system` against `emu.getsystemid()` before reading. If the screenshot fails or exceeds 1572864 bytes, field values are still returned and the image is omitted with a reason. " +
      "RETURNS: JSON text `{ fields: { [name]: number }, ... }` plus an optional MCP image block.",
    inputSchema: {
      type: "object",
      required: ["layout", "group"],
      properties: {
        layout: { type: "string", description: "Layout name (as returned by bizhawk_list_layouts)." },
        group: { type: "string", description: "Group name within the layout (as returned by bizhawk_list_layouts)." },
        screenshot: { type: "boolean", default: false, description: "When true, capture a screenshot during the same bridge call and attach it inline as one image block." },
        raw: { type: "boolean", default: false, description: "Return plain unsigned integers instead of applying layout formatting (signed/hex/enum/bitfield)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bizhawk_write_layout",
    description:
      "PURPOSE: Write one or more named fields in a memory layout group in a single bridge round-trip. " +
      "USAGE: Prefer this over calling bizhawk_write8/16/32 when a layout exists (e.g. setting `rupees`, `hp`, or `hookshot` in `alttpr`). " +
      "BEHAVIOR: DESTRUCTIVE TO LIVE MEMORY: overwrites the resolved addresses. Validates layout, group, field names, width integer range, and `system` against `emu.getsystemid()` before writing anything. " +
      "RETURNS: JSON object `{ written: { [name]: number } }` (addresses are not echoed).",
    inputSchema: {
      type: "object",
      required: ["layout", "group", "values"],
      properties: {
        layout: { type: "string", description: "Layout name (as returned by bizhawk_list_layouts)." },
        group: { type: "string", description: "Group name within the layout." },
        values: {
          type: "object",
          additionalProperties: { type: "integer", minimum: 0 },
          description: "Map of field name to non-negative integer value (must fit the field's width).",
        },
      },
      additionalProperties: false,
    },
  },
];

export async function handleLayoutTool(
  name: string,
  p: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  const { bh, layoutsDir } = ctx;

  switch (name) {
    case "bizhawk_list_layouts": {
      const loaded = loadLayouts(layoutsDir);
      const layouts = Array.from(loaded.layouts.values()).map((def) => ({
        name: def.name,
        system: def.system ?? null,
        groups: Object.keys(def.groups),
      }));
      return ok(JSON.stringify({ layouts, errors: loaded.errors }));
    }

    case "bizhawk_observe": {
      const layoutName = p.layout as string;
      const groupName = p.group as string;
      const wantScreenshot = Boolean(p.screenshot);
      const raw = p.raw === true;

      const loaded = loadLayouts(layoutsDir);
      const { layout, group } = resolveLayoutGroup(loaded, layoutName, groupName);

      if (layout.system !== undefined) {
        let activeSystem = bh.getSystemId();
        if (activeSystem === null) {
          const info = await bh.call<{ system_id?: string }>("get_info");
          activeSystem = info.system_id ?? null;
        }
        if (activeSystem && activeSystem !== layout.system) {
          throw new Error(
            `System mismatch for layout "${layout.name}": expected "${layout.system}", loaded core is "${activeSystem}". No memory was read.`,
          );
        }
      }

      const screenshotPath = wantScreenshot ? tempScreenshotPath("bizhawk-observe") : undefined;
      const rpcParams: Record<string, unknown> = {
        fields: group.fields.map((f) => ({
          domain: f.domain,
          address: f.address,
          width: f.width,
        })),
      };
      if (screenshotPath) {
        rpcParams.screenshot_path = screenshotPath;
      }

      const res = await bh.call<{ values: number[]; screenshot_error?: string }>(
        "read_fields",
        rpcParams,
      );
      const fields: Record<string, unknown> = {};
      for (let i = 0; i < group.fields.length; i++) {
        const f = group.fields[i];
        fields[f.name] = raw ? res.values[i] : formatFieldValue(f, res.values[i]);
      }

      const payload: Record<string, unknown> = { fields };
      const content: ContentBlock[] = [];
      let imageBlock: { type: "image"; data: string; mimeType: "image/png" } | undefined;

      if (wantScreenshot && screenshotPath) {
        payload.screenshot_path = screenshotPath;
        if (res.screenshot_error) {
          payload.screenshot_error = res.screenshot_error;
        } else {
          const { image, error } = readInlinePng(screenshotPath);
          if (image) {
            imageBlock = image;
          } else {
            payload.screenshot_error = error;
          }
        }
      }

      content.push({ type: "text", text: JSON.stringify(payload) });
      if (imageBlock) content.push(imageBlock);
      return { content };
    }

    case "bizhawk_write_layout": {
      const layoutName = p.layout as string;
      const groupName = p.group as string;
      const rawValues = p.values;
      if (typeof rawValues !== "object" || rawValues === null || Array.isArray(rawValues)) {
        throw new Error("bizhawk_write_layout requires 'values' as an object mapping field names to integers");
      }
      const entries = Object.entries(rawValues as Record<string, unknown>);
      if (entries.length === 0) {
        throw new Error("bizhawk_write_layout requires at least one field in 'values'");
      }

      const loaded = loadLayouts(layoutsDir);
      const { layout, group } = resolveLayoutGroup(loaded, layoutName, groupName);

      const fieldMap = new Map(group.fields.map((f) => [f.name, f]));
      const widthMax = (w: string): number => (w === "u8" ? 0xff : w.startsWith("u16") ? 0xffff : 0xffffffff);
      const writes: { domain: string; address: number; width: string; value: number }[] = [];
      const written: Record<string, number> = {};

      for (const [fieldName, val] of entries) {
        const def = fieldMap.get(fieldName);
        if (!def) {
          const avail = group.fields.map((f) => f.name).join(", ");
          throw new Error(`Unknown field "${fieldName}" in layout "${layout.name}" group "${groupName}". Available fields: ${avail || "(none)"}.`);
        }
        const max = widthMax(def.width);
        if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > max) {
          throw new Error(`Value ${String(val)} for field "${fieldName}" (${def.width}) must be an integer in 0..${max}.`);
        }
        writes.push({ domain: def.domain, address: def.address, width: def.width, value: val });
        written[fieldName] = val;
      }

      if (layout.system !== undefined) {
        let activeSystem = bh.getSystemId();
        if (activeSystem === null) {
          const info = await bh.call<{ system_id?: string }>("get_info");
          activeSystem = info.system_id ?? null;
        }
        if (activeSystem && activeSystem !== layout.system) {
          throw new Error(
            `System mismatch for layout "${layout.name}": expected "${layout.system}", loaded core is "${activeSystem}". No memory was written.`,
          );
        }
      }

      await bh.call<{ written: number }>("write_fields", { writes });
      return ok(JSON.stringify({ written }));
    }

    default:
      return null;
  }
}
