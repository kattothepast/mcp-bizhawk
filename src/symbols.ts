import fs from "node:fs";
import path from "node:path";

export const SYMBOL_FORMATS = ["auto", "wla", "nocash", "mlb", "dbg", "nl"] as const;
export type SymbolFormat = (typeof SYMBOL_FORMATS)[number];

export interface SymbolEntry {
  name: string;
  address: number;
}

export interface SymbolMatch {
  name: string;
  address: number;
  offset?: number;
}

const NEAREST_MAX_OFFSET = 0x100;

export function parseWlaSym(text: string): SymbolEntry[] {
  const entries: SymbolEntry[] = [];
  let section: string | null = null; // null = headerless (before first [section])

  for (const rawLine of text.split(/\r?\n/)) {
    // Strip semicolon comments and trim
    const semi = rawLine.indexOf(";");
    const line = (semi === -1 ? rawLine : rawLine.slice(0, semi)).trim();
    if (line.length === 0) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }

    if (section !== null && section !== "labels") continue;

    // BB:AAAA Name  (or B:AAAA, BB:AAAA, etc.)
    const banked = line.match(/^([0-9a-fA-F]+):([0-9a-fA-F]+)\s+(\S+)/);
    if (banked) {
      const bank = parseInt(banked[1], 16);
      const offset = parseInt(banked[2], 16);
      const name = banked[3];
      entries.push({ name, address: ((bank << 16) | offset) >>> 0 });
      continue;
    }

    // AAAAAA Name (flat hex address)
    const flat = line.match(/^([0-9a-fA-F]{4,8})\s+(\S+)/);
    if (flat) {
      const address = parseInt(flat[1], 16) >>> 0;
      const name = flat[2];
      entries.push({ name, address });
    }
  }

  return entries;
}

export function parseNocashSym(text: string): SymbolEntry[] {
  const entries: SymbolEntry[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const semi = rawLine.indexOf(";");
    const line = (semi === -1 ? rawLine : rawLine.slice(0, semi)).trim();
    if (line.length === 0) continue;
    if (line.startsWith("[") && line.endsWith("]")) continue;

    // BB:AAAA Name
    const banked = line.match(/^([0-9a-fA-F]+):([0-9a-fA-F]+)\s+(\S+)/);
    if (banked) {
      const bank = parseInt(banked[1], 16);
      const offset = parseInt(banked[2], 16);
      entries.push({ name: banked[3], address: ((bank << 16) | offset) >>> 0 });
      continue;
    }

    // BBBBAAAA Name (or flat hex address)
    const flat = line.match(/^([0-9a-fA-F]{4,8})\s+(\S+)/);
    if (flat) {
      entries.push({ name: flat[2], address: parseInt(flat[1], 16) >>> 0 });
    }
  }

  return entries;
}

export function parseMesenMlb(text: string): SymbolEntry[] {
  const entries: SymbolEntry[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("//") || line.startsWith("#")) continue;

    const parts = line.split(":");
    if (parts.length < 3) continue;

    const type = parts[0].trim();
    const addrField = parts[1].trim();
    const name = parts[2].trim();
    if (type.length === 0 || name.length === 0) continue;

    const addrMatch = addrField.match(/^([0-9a-fA-F]+)(?:-[0-9a-fA-F]+)?$/);
    if (!addrMatch) continue;

    entries.push({ name, address: parseInt(addrMatch[1], 16) >>> 0 });
  }

  return entries;
}

export function parseCa65Dbg(text: string): SymbolEntry[] {
  const entries: SymbolEntry[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.startsWith("sym\t") && !rawLine.startsWith("sym ")) continue;

    const body = rawLine.slice(4);
    if (/(?:^|[,\s])type=imp(?=$|[,\s])/.test(body)) continue;

    const nameMatch = body.match(/(?:^|[,\s])name="([^"]+)"/);
    const valMatch = body.match(/(?:^|[,\s])val=(0[xX][0-9a-fA-F]+|[0-9]+)(?=$|[,\s])/);
    if (!nameMatch || !valMatch) continue;

    const rawVal = valMatch[1];
    const address = (rawVal.startsWith("0x") || rawVal.startsWith("0X")
      ? parseInt(rawVal, 16)
      : parseInt(rawVal, 10)) >>> 0;
    entries.push({ name: nameMatch[1], address });
  }

  return entries;
}

export function parseFceuxNl(text: string): SymbolEntry[] {
  const entries: SymbolEntry[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || !line.startsWith("$")) continue;

    const match = line.match(/^\$([0-9a-fA-F]+)#([^#]*)/);
    if (!match) continue;

    const name = match[2].trim();
    if (name.length === 0) continue;

    entries.push({ name, address: parseInt(match[1], 16) >>> 0 });
  }

  return entries;
}

export function detectSymbolFormat(filePath: string, text: string): Exclude<SymbolFormat, "auto"> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mlb") return "mlb";
  if (ext === ".dbg") return "dbg";
  if (ext === ".nl") return "nl";

  if (/\[labels\]/i.test(text) || /^[0-9a-fA-F]{2}:[0-9a-fA-F]{4}\s/m.test(text)) return "wla";
  if (/^sym\t/m.test(text)) return "dbg";
  if (/^\$[0-9a-fA-F]+#/m.test(text)) return "nl";
  if (/^[A-Za-z]+:[0-9a-fA-F]+:/m.test(text)) return "mlb";
  if (/^[0-9a-fA-F]{8}\s+\S+/m.test(text)) return "nocash";
  return "wla";
}

function parseByFormat(text: string, format: Exclude<SymbolFormat, "auto">): SymbolEntry[] {
  switch (format) {
    case "wla":
      return parseWlaSym(text);
    case "nocash":
      return parseNocashSym(text);
    case "mlb":
      return parseMesenMlb(text);
    case "dbg":
      return parseCa65Dbg(text);
    case "nl":
      return parseFceuxNl(text);
  }
}

export class SymbolTable {
  private sourcePath: string | null = null;
  private byName = new Map<string, number>();
  private byAddr = new Map<number, string[]>();
  private sorted: SymbolEntry[] = [];

  get status(): { path: string | null; count: number } {
    return { path: this.sourcePath, count: this.byName.size };
  }

  get size(): number {
    return this.byName.size;
  }

  clear(): void {
    this.sourcePath = null;
    this.byName.clear();
    this.byAddr.clear();
    this.sorted = [];
  }

  private loadEntries(entries: SymbolEntry[], sourcePath: string | null): void {
    this.clear();
    this.sourcePath = sourcePath;
    for (const e of entries) {
      this.byName.set(e.name, e.address);
      const list = this.byAddr.get(e.address);
      if (list) {
        if (!list.includes(e.name)) list.push(e.name);
      } else {
        this.byAddr.set(e.address, [e.name]);
      }
    }
    this.sorted = Array.from(this.byName.entries())
      .map(([name, address]) => ({ name, address }))
      .sort((a, b) => a.address - b.address || a.name.localeCompare(b.name));
  }

  loadFromText(text: string, sourcePath: string | null = null): { path: string | null; count: number } {
    this.loadEntries(parseWlaSym(text), sourcePath);
    return this.status;
  }

  loadFile(
    filePath: string,
    format: SymbolFormat = "auto",
  ): { path: string; count: number; format: Exclude<SymbolFormat, "auto"> } {
    if (!(SYMBOL_FORMATS as readonly string[]).includes(format)) {
      throw new Error(
        `Invalid symbol format "${String(format)}". Expected one of: ${SYMBOL_FORMATS.join(", ")}.`,
      );
    }
    const resolved = path.resolve(filePath);
    const text = fs.readFileSync(resolved, "utf8");
    const resolvedFormat: Exclude<SymbolFormat, "auto"> =
      format === "auto" ? detectSymbolFormat(resolved, text) : format;
    this.loadEntries(parseByFormat(text, resolvedFormat), resolved);
    return { path: resolved, count: this.size, format: resolvedFormat };
  }

  resolve(name: string): number {
    const exact = this.byName.get(name);
    if (exact !== undefined) return exact;
    if (this.byName.size === 0) {
      throw new Error(`Unknown symbol "${name}" (no .sym file is currently loaded; call bizhawk_symbols with action='load' or set BIZHAWK_SYMBOLS).`);
    }
    const suggestions = this.lookupByName(name, 5).map((m) => m.name);
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    throw new Error(`Unknown symbol "${name}".${hint}`);
  }

  exactLabel(address: number): string | undefined {
    const list = this.byAddr.get(address);
    return list && list.length > 0 ? list[0] : undefined;
  }

  formatAddress(address: number, maxOffset = NEAREST_MAX_OFFSET): string | undefined {
    const exact = this.exactLabel(address);
    if (exact !== undefined) return exact;
    if (this.sorted.length === 0) return undefined;

    // Binary search for largest address <= target
    let lo = 0;
    let hi = this.sorted.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid].address <= address) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best === -1) return undefined;
    const entry = this.sorted[best];
    const diff = address - entry.address;
    if (diff === 0) return entry.name;
    if (diff <= maxOffset) return `${entry.name}+0x${diff.toString(16).toUpperCase()}`;
    return undefined;
  }

  lookupByName(query: string, limit = 20): SymbolMatch[] {
    const q = query.toLowerCase();
    const out: SymbolMatch[] = [];
    // Exact matches first
    const exact = this.byName.get(query);
    if (exact !== undefined) {
      out.push({ name: query, address: exact });
    }
    for (const entry of this.sorted) {
      if (out.length >= limit) break;
      if (entry.name === query) continue;
      if (entry.name.toLowerCase().includes(q)) {
        out.push({ name: entry.name, address: entry.address });
      }
    }
    return out;
  }

  lookupByAddress(address: number, limit = 20, maxOffset = NEAREST_MAX_OFFSET): SymbolMatch[] {
    const exact = this.byAddr.get(address);
    if (exact && exact.length > 0) {
      return exact.slice(0, limit).map((name) => ({ name, address, offset: 0 }));
    }
    if (this.sorted.length === 0) return [];
    let lo = 0;
    let hi = this.sorted.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid].address <= address) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best === -1) return [];
    const entry = this.sorted[best];
    const offset = address - entry.address;
    if (offset > maxOffset) return [];
    return [{ name: entry.name, address: entry.address, offset }];
  }
}

export const defaultSymbols = new SymbolTable();
