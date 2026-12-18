import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { BizhawkServer } from "./bizhawk.js";
import { getLayoutsDir } from "./layouts.js";
import { defaultSymbols } from "./symbols.js";
import { CORE_TOOLS, handleCoreTool } from "./tools/core.js";
import { DEBUG_TOOLS, handleDebugTool } from "./tools/debug.js";
import { handleInputTool, INPUT_TOOLS } from "./tools/input.js";
import { handleLayoutTool, LAYOUT_TOOLS } from "./tools/layouts.js";
import { handleLifecycleTool, LIFECYCLE_TOOLS } from "./tools/lifecycle.js";
import { handleMemoryTool, MEMORY_TOOLS } from "./tools/memory.js";
import {
  MAX_IMAGE_BYTES,
  readInlinePng,
  type BizhawkClient,
  type ToolContext,
  type ToolOptions,
  type ToolResult,
} from "./tools/shared.js";

export { MAX_IMAGE_BYTES, readInlinePng };
export type { BizhawkClient, ToolOptions };

const TOOLS: Tool[] = [
  ...CORE_TOOLS,
  ...MEMORY_TOOLS,
  ...INPUT_TOOLS,
  ...LAYOUT_TOOLS,
  ...DEBUG_TOOLS,
  ...LIFECYCLE_TOOLS,
];

const HANDLERS = [
  handleCoreTool,
  handleMemoryTool,
  handleInputTool,
  handleLayoutTool,
  handleDebugTool,
  handleLifecycleTool,
];

export function registerTools(server: Server, bh: BizhawkServer, opts: ToolOptions = {}): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;
    return handleToolCall(name, args as Record<string, unknown>, bh, opts);
  });
}

export async function handleToolCall(
  name: string,
  p: Record<string, unknown>,
  bh: BizhawkClient,
  opts: ToolOptions = {},
): Promise<ToolResult> {
  const ctx: ToolContext = {
    bh,
    opts,
    layoutsDir: opts.layoutsDir ?? getLayoutsDir(),
    symbols: opts.symbols ?? defaultSymbols,
  };
  for (const handler of HANDLERS) {
    const result = await handler(name, p, ctx);
    if (result !== null) return result;
  }
  throw new Error(`Unknown tool: ${name}`);
}
