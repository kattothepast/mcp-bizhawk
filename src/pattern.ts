import type { SymbolTable } from "./symbols.js";

export interface ParsedPattern {
  bytes: number[];
  masks: number[];
}

const MIN_PATTERN_BYTES = 1;
const MAX_PATTERN_BYTES = 256;
const HEX_OR_WILDCARD = /^[0-9a-fA-F?]$/;

function parsePair(hi: string, lo: string, token: string): [number, number] {
  if (!HEX_OR_WILDCARD.test(hi) || !HEX_OR_WILDCARD.test(lo)) {
    throw new Error(`Invalid byte pattern token "${token}": expected hex digits (0-9, a-f, A-F) or "?".`);
  }

  const hiMask = hi === "?" ? 0x00 : 0xf0;
  const hiVal = hi === "?" ? 0x00 : parseInt(hi, 16) << 4;
  const loMask = lo === "?" ? 0x00 : 0x0f;
  const loVal = lo === "?" ? 0x00 : parseInt(lo, 16);

  return [hiVal | loVal, hiMask | loMask];
}

export function parseBytePattern(input: string): ParsedPattern {
  if (typeof input !== "string") {
    throw new Error("Byte pattern must be a non-empty string.");
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new Error("Byte pattern must not be empty or whitespace-only.");
  }

  const tokens = trimmed.split(/[\s,]+/).filter((t) => t.length > 0);
  const bytes: number[] = [];
  const masks: number[] = [];

  for (const token of tokens) {
    if (token.length === 1) {
      if (token === "?") {
        bytes.push(0x00);
        masks.push(0x00);
        continue;
      }
      throw new Error(`Invalid byte pattern token "${token}": single-character tokens must be "?" (wildcard).`);
    }

    if (token.length === 2) {
      const [byte, mask] = parsePair(token[0], token[1], token);
      bytes.push(byte);
      masks.push(mask);
      continue;
    }

    if (token.length % 2 !== 0) {
      throw new Error(`Invalid byte pattern token "${token}": compact hex tokens must have an even number of characters.`);
    }

    for (let i = 0; i < token.length; i += 2) {
      const [byte, mask] = parsePair(token[i], token[i + 1], token);
      bytes.push(byte);
      masks.push(mask);
    }
  }

  if (bytes.length < MIN_PATTERN_BYTES || bytes.length > MAX_PATTERN_BYTES) {
    throw new Error(`Byte pattern length must be between ${MIN_PATTERN_BYTES} and ${MAX_PATTERN_BYTES} bytes (got ${bytes.length}).`);
  }

  if (masks.every((m) => m === 0)) {
    throw new Error("Byte pattern must contain at least one non-wildcard nibble.");
  }

  return { bytes, masks };
}

export function formatPatternResult(
  raw: {
    addresses?: unknown;
    count?: number;
    scanned?: number;
    domain?: string;
    truncated?: boolean;
  },
  symbols?: SymbolTable,
): string {
  const addresses = Array.isArray(raw.addresses) ? (raw.addresses as number[]) : [];
  const out: {
    addresses: number[];
    count: number;
    scanned: number;
    domain: string;
    truncated: boolean;
    matches?: Array<{ address: number; hex: string; symbol: string | null }>;
  } = {
    addresses,
    count: raw.count ?? addresses.length,
    scanned: raw.scanned ?? 0,
    domain: raw.domain ?? "",
    truncated: raw.truncated === true,
  };

  if (symbols && symbols.size > 0) {
    out.matches = addresses.map((a) => ({
      address: a,
      hex: "0x" + a.toString(16).toUpperCase(),
      symbol: symbols.formatAddress(a) ?? null,
    }));
  }

  return JSON.stringify(out);
}
