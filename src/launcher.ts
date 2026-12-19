import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hideMainWindow,
  USER32_SHOW_WINDOW_PS,
  type WindowHiderFn,
  type WindowHiderHandle,
} from "./window-hider.js";

export const DEFAULT_EMUHAWK_EXE = "C:\\Users\\cody\\Projects\\bizhawk-mcp\\EmuHawk.exe";
export const DEFAULT_STOP_TIMEOUT_MS = 5_000;

export interface GenerateConfigOptions {
  exe: string;
  baseCfgPath: string;
  finalCfgPath: string;
  saveRamRoot: string;
  cores?: Record<string, string>;
  mute?: boolean;
  unthrottled?: boolean;
}

export interface LaunchOptions {
  rom: string;
  host: string;
  port: number;
  luaPath: string;
  exe?: string;
  cores?: Record<string, string>;
  movie?: string;
  mute?: boolean;
  unthrottled?: boolean;
  visible?: boolean;
}

export interface LauncherStatus {
  running: boolean;
  pid: number | null;
  rom: string | null;
  exe: string | null;
  cores: Record<string, string> | null;
  hidden: boolean;
  warning?: string;
}

export interface SpawnedProcess {
  pid?: number;
  exitCode: number | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: () => void): unknown;
}

export interface LauncherSpawnOptions {
  windowsHide?: boolean;
}

export interface LauncherDeps {
  spawn?: (cmd: string, args: string[], opts?: LauncherSpawnOptions) => SpawnedProcess;
  generateConfig?: (opts: GenerateConfigOptions) => void;
  existsSync?: (p: string) => boolean;
  rmSync?: typeof fs.rmSync;
  hideWindow?: WindowHiderFn;
  stopTimeoutMs?: number;
}

function psQuote(s: string): string {
  return `'${String(s).replace(/'/g, "''")}'`;
}

export function buildConfigGenScript(exe: string, baseCfgPath: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    USER32_SHOW_WINDOW_PS,
    "if (-not ('BizhawkCfgWin' -as [type])) {",
    "  Add-Type -TypeDefinition '",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class BizhawkCfgWin {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lp, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int n);',
    "  public static IntPtr FindMain(uint pid) {",
    "    IntPtr found = IntPtr.Zero;",
    "    EnumWindows((h, l) => {",
    "      uint p; GetWindowThreadProcessId(h, out p);",
    "      if (p == pid) {",
    "        var sb = new StringBuilder(128);",
    "        GetWindowText(h, sb, sb.Capacity);",
    '        if (sb.ToString().Contains("BizHawk")) { found = h; return false; }',
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return found;",
    "  }",
    "}'",
    "}",
    `$cfg = ${psQuote(baseCfgPath)}`,
    `$p = Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${psQuote(`--config=${baseCfgPath}`)} -WindowStyle Hidden -PassThru`,
    "$deadline = [DateTime]::UtcNow.AddSeconds(15)",
    "$savedHwnd = [IntPtr]::Zero",
    "while ([DateTime]::UtcNow -lt $deadline -and -not $p.HasExited) {",
    "  try { $p.Refresh() } catch { break }",
    "  $hwnd = $p.MainWindowHandle",
    "  if ($hwnd -eq [IntPtr]::Zero) { $hwnd = [BizhawkCfgWin]::FindMain([uint32]$p.Id) }",
    "  if ($hwnd -ne [IntPtr]::Zero) {",
    "    $savedHwnd = $hwnd",
    "    [void][BizhawkWin32]::ShowWindow($savedHwnd, 0)",
    "    break",
    "  }",
    "  Start-Sleep -Milliseconds 100",
    "}",
    "Start-Sleep -Milliseconds 500",
    "if (-not $p.HasExited -and $savedHwnd -ne [IntPtr]::Zero) {",
    "  [void][BizhawkCfgWin]::PostMessage($savedHwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)",
    "  [void]$p.WaitForExit(5000)",
    "}",
    "if (-not $p.HasExited) {",
    "  try { $p.Kill() } catch {}",
    "  try { [void]$p.WaitForExit(2000) } catch {}",
    "}",
    "if (Test-Path -LiteralPath $cfg) {",
    "  $null = [System.IO.File]::ReadAllText($cfg).TrimStart([char]0xFEFF) | ConvertFrom-Json",
    "}",
  ].join("\n");
}

function sanitizeSystemDirName(system: unknown): string {
  if (typeof system !== "string") return "default";
  const cleaned = system
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  return cleaned.length > 0 ? cleaned : "default";
}

export function applyConfigOverrides(
  cfg: Record<string, unknown>,
  opts: Pick<GenerateConfigOptions, "saveRamRoot" | "cores" | "mute" | "unthrottled">,
): Record<string, unknown> {
  const existingCores =
    cfg.PreferredCores && typeof cfg.PreferredCores === "object" && !Array.isArray(cfg.PreferredCores)
      ? (cfg.PreferredCores as Record<string, unknown>)
      : {};
  cfg.PreferredCores = { ...existingCores, ...(opts.cores ?? {}) };
  if (opts.mute) {
    cfg.SoundEnabled = false;
    cfg.SoundEnabledNormal = false;
    cfg.SoundEnabledRWFF = false;
  }
  if (opts.unthrottled) {
    cfg.Unthrottled = true;
  }

  fs.mkdirSync(opts.saveRamRoot, { recursive: true });
  const pathEntries =
    cfg.PathEntries && typeof cfg.PathEntries === "object" && !Array.isArray(cfg.PathEntries)
      ? (cfg.PathEntries as Record<string, unknown>)
      : null;
  const paths = pathEntries && Array.isArray(pathEntries.Paths) ? pathEntries.Paths : null;
  if (paths) {
    const usedNames = new Set<string>();
    for (const entry of paths) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (rec.Type !== "Save RAM") continue;
      const baseName = sanitizeSystemDirName(rec.System);
      let dirName = baseName;
      let suffix = 2;
      while (usedNames.has(dirName.toLowerCase())) {
        dirName = `${baseName}-${suffix++}`;
      }
      usedNames.add(dirName.toLowerCase());
      const saveRamDir = path.join(opts.saveRamRoot, dirName);
      fs.mkdirSync(saveRamDir, { recursive: true });
      rec.Path = saveRamDir;
    }
  }

  return cfg;
}

export function generateBizhawkConfig(opts: GenerateConfigOptions): void {
  // A bare partial JSON --config hangs EmuHawk; generate a full default config first.
  const script = buildConfigGenScript(opts.exe, opts.baseCfgPath);

  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
    { encoding: "utf8", timeout: 30_000, windowsHide: true },
  );
  if (res.error) throw res.error;
  if (!fs.existsSync(opts.baseCfgPath)) {
    throw new Error(
      `Failed to generate base BizHawk config at ${opts.baseCfgPath} (exit ${res.status}): ${res.stderr || res.stdout}`,
    );
  }

  const raw = fs.readFileSync(opts.baseCfgPath, "utf8").replace(/^\uFEFF/, "");
  const cfg = JSON.parse(raw) as Record<string, unknown>;
  applyConfigOverrides(cfg, opts);
  fs.writeFileSync(opts.finalCfgPath, JSON.stringify(cfg, null, 2), "utf8");
}

function isMuteEnvEnabled(): boolean {
  const val = process.env.BIZHAWK_MUTE;
  if (!val) return false;
  return val === "1" || val.toLowerCase() === "true";
}

function isUnthrottledEnvEnabled(): boolean {
  const val = process.env.BIZHAWK_UNTHROTTLED;
  if (!val) return false;
  return val === "1" || val.toLowerCase() === "true";
}

function isVisibleEnvEnabled(): boolean {
  const val = process.env.BIZHAWK_VISIBLE;
  if (!val) return false;
  return val === "1" || val.toLowerCase() === "true";
}

export class BizhawkLauncher {
  private readonly deps: Required<LauncherDeps>;
  private child: SpawnedProcess | null = null;
  private hider: WindowHiderHandle | null = null;
  private rom: string | null = null;
  private exe: string | null = null;
  private cores: Record<string, string> | null = null;
  private hidden = false;
  private warning: string | null = null;
  private tempFiles: string[] = [];
  private stopping: Promise<{ stopped: boolean; pid: number | null }> | null = null;

  constructor(deps: LauncherDeps = {}) {
    this.deps = {
      spawn:
        deps.spawn ??
        ((cmd, args, spawnOpts) =>
          spawn(cmd, args, {
            stdio: "ignore",
            detached: false,
            windowsHide: spawnOpts?.windowsHide ?? false,
          })),
      generateConfig: deps.generateConfig ?? generateBizhawkConfig,
      existsSync: deps.existsSync ?? fs.existsSync,
      rmSync: deps.rmSync ?? fs.rmSync,
      hideWindow: deps.hideWindow ?? hideMainWindow,
      stopTimeoutMs: deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
    };
  }

  private isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  private removeFiles(files: readonly string[]): void {
    for (const file of files) {
      try {
        this.deps.rmSync(file, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures for temporary config files and Save RAM directories.
      }
    }
  }

  private stopHider(): void {
    const hider = this.hider;
    this.hider = null;
    if (hider) {
      try {
        hider.stop();
      } catch {
        // Ignore errors stopping a helper that may already have exited.
      }
    }
  }

  private cleanupTempAndReset(): void {
    this.stopHider();
    const files = this.tempFiles;
    this.tempFiles = [];
    this.child = null;
    this.rom = null;
    this.exe = null;
    this.cores = null;
    this.hidden = false;
    this.warning = null;
    this.removeFiles(files);
  }

  start(opts: LaunchOptions): LauncherStatus {
    if (this.isRunning()) {
      throw new Error(
        `BizHawk is already running (pid ${this.child!.pid ?? "unknown"}). Call stop or restart first.`,
      );
    }
    if (this.child !== null || this.tempFiles.length > 0) {
      this.cleanupTempAndReset();
    }

    const exe = opts.exe || process.env.BIZHAWK_EXE || DEFAULT_EMUHAWK_EXE;

    if (!this.deps.existsSync(exe)) {
      throw new Error(`EmuHawk executable not found: ${exe}`);
    }
    if (!opts.rom || !this.deps.existsSync(opts.rom)) {
      throw new Error(`ROM file not found: ${opts.rom}`);
    }
    if (!opts.luaPath || !this.deps.existsSync(opts.luaPath)) {
      throw new Error(`Lua bridge script not found: ${opts.luaPath}`);
    }
    if (opts.movie && !this.deps.existsSync(opts.movie)) {
      throw new Error(`Movie file not found: ${opts.movie}`);
    }
    if (typeof opts.host !== "string" || opts.host.trim().length === 0) {
      throw new Error("host must be a non-empty string.");
    }
    if (typeof opts.port !== "number" || !Number.isFinite(opts.port) || opts.port <= 0) {
      throw new Error("port must be a positive number.");
    }

    const hasCores = opts.cores !== undefined && Object.keys(opts.cores).length > 0;
    const mute = opts.mute ?? isMuteEnvEnabled();
    const unthrottled = opts.unthrottled ?? isUnthrottledEnvEnabled();
    const visible = opts.visible ?? isVisibleEnvEnabled();
    const hidden = !visible;
    const tempFiles: string[] = [];

    let child: SpawnedProcess;
    try {
      const id = crypto.randomUUID();
      const baseCfgPath = path.join(os.tmpdir(), `bizhawk-mcp-base-${id}.ini`);
      const finalCfgPath = path.join(os.tmpdir(), `bizhawk-mcp-cfg-${id}.ini`);
      const saveRamRoot = path.join(os.tmpdir(), `bizhawk-mcp-saveram-${id}`);
      tempFiles.push(baseCfgPath, finalCfgPath, saveRamRoot);
      this.deps.generateConfig({
        exe,
        baseCfgPath,
        finalCfgPath,
        saveRamRoot,
        ...(hasCores ? { cores: opts.cores } : {}),
        ...(mute ? { mute: true } : {}),
        ...(unthrottled ? { unthrottled: true } : {}),
      });

      const args = [
        `--config=${finalCfgPath}`,
        `--socket_ip=${opts.host}`,
        `--socket_port=${opts.port}`,
        `--lua=${opts.luaPath}`,
        ...(opts.movie ? [`--movie=${opts.movie}`] : []),
        opts.rom,
      ];

      child = this.deps.spawn(exe, args, { windowsHide: hidden });
    } catch (err) {
      this.removeFiles(tempFiles);
      throw err;
    }

    let hider: WindowHiderHandle | null = null;
    let warning: string | null = null;
    if (hidden && typeof child.pid === "number") {
      try {
        hider = this.deps.hideWindow(child.pid);
      } catch (err) {
        warning = `Failed to start window hider: ${(err as Error).message}`;
      }
    }

    this.child = child;
    this.hider = hider;
    this.rom = opts.rom;
    this.exe = exe;
    this.cores = hasCores ? { ...opts.cores } : null;
    this.hidden = hidden;
    this.warning = warning;
    this.tempFiles = tempFiles;

    child.once("exit", () => {
      if (this.child === child) {
        this.cleanupTempAndReset();
      }
    });

    return this.status();
  }

  async stop(): Promise<{ stopped: boolean; pid: number | null }> {
    if (this.stopping) {
      return this.stopping;
    }
    if (!this.isRunning()) {
      this.cleanupTempAndReset();
      return { stopped: false, pid: null };
    }

    const child = this.child!;
    const pid = child.pid ?? null;

    const run = async (): Promise<{ stopped: boolean; pid: number | null }> => {
      let exited = child.exitCode !== null;
      let resolveExit: (() => void) | null = null;
      child.once("exit", () => {
        exited = true;
        const fn = resolveExit;
        resolveExit = null;
        fn?.();
      });

      try {
        child.kill();
      } catch {
        // Ignore kill errors if the process already exited.
      }

      if (!exited && child.exitCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            resolveExit = null;
            if (child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Ignore fallback kill errors if the process already exited.
              }
            }
            resolve();
          }, this.deps.stopTimeoutMs);
          timer.unref?.();

          resolveExit = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }

      if (this.child === child) {
        this.cleanupTempAndReset();
      }
      return { stopped: true, pid };
    };

    const promise = run().finally(() => {
      if (this.stopping === promise) {
        this.stopping = null;
      }
    });
    this.stopping = promise;
    return promise;
  }

  async restart(opts: LaunchOptions): Promise<LauncherStatus> {
    await this.stop();
    return this.start(opts);
  }

  status(): LauncherStatus {
    if (!this.isRunning()) {
      return {
        running: false,
        pid: null,
        rom: null,
        exe: null,
        cores: null,
        hidden: false,
      };
    }
    return {
      running: true,
      pid: this.child!.pid ?? null,
      rom: this.rom,
      exe: this.exe,
      cores: this.cores ? { ...this.cores } : null,
      hidden: this.hidden,
      ...(this.warning !== null ? { warning: this.warning } : {}),
    };
  }
}
