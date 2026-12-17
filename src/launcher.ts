import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_EMUHAWK_EXE = "C:\\Users\\cody\\Projects\\bizhawk-mcp\\EmuHawk.exe";

export interface GenerateConfigOptions {
  exe: string;
  baseCfgPath: string;
  finalCfgPath: string;
  cores?: Record<string, string>;
}

export interface LaunchOptions {
  rom: string;
  host: string;
  port: number;
  luaPath: string;
  exe?: string;
  cores?: Record<string, string>;
  movie?: string;
}

export interface LauncherStatus {
  running: boolean;
  pid: number | null;
  rom: string | null;
  exe: string | null;
  cores: Record<string, string> | null;
}

export interface SpawnedProcess {
  pid?: number;
  exitCode: number | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: () => void): unknown;
}

export interface LauncherDeps {
  spawn?: (cmd: string, args: string[]) => SpawnedProcess;
  generateConfig?: (opts: GenerateConfigOptions) => void;
  existsSync?: (p: string) => boolean;
  rmSync?: typeof fs.rmSync;
}

function psQuote(s: string): string {
  return `'${String(s).replace(/'/g, "''")}'`;
}

export function generateBizhawkConfig(opts: GenerateConfigOptions): void {
  // A bare partial JSON --config hangs EmuHawk; generate a full default config first.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Start-Process -FilePath ${psQuote(opts.exe)} -ArgumentList ${psQuote(`--config=${opts.baseCfgPath}`)} -PassThru`,
    "$deadline = [DateTime]::UtcNow.AddSeconds(15)",
    "while (-not $p.HasExited -and $p.MainWindowHandle -eq 0 -and [DateTime]::UtcNow -lt $deadline) {",
    "  Start-Sleep -Milliseconds 100",
    "  try { $p.Refresh() } catch {}",
    "}",
    "Start-Sleep -Milliseconds 1000",
    "if (-not $p.HasExited) {",
    "  [void]$p.CloseMainWindow()",
    "  if (-not $p.WaitForExit(5000)) {",
    "    try { $p.Kill() } catch {}",
    "    try { [void]$p.WaitForExit(2000) } catch {}",
    "  }",
    "}",
  ].join("; ");

  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (res.error) throw res.error;
  if (!fs.existsSync(opts.baseCfgPath)) {
    throw new Error(
      `Failed to generate base BizHawk config at ${opts.baseCfgPath} (exit ${res.status}): ${res.stderr || res.stdout}`,
    );
  }

  const raw = fs.readFileSync(opts.baseCfgPath, "utf8").replace(/^\uFEFF/, "");
  const cfg = JSON.parse(raw) as Record<string, unknown>;
  const existingCores =
    cfg.PreferredCores && typeof cfg.PreferredCores === "object" && !Array.isArray(cfg.PreferredCores)
      ? (cfg.PreferredCores as Record<string, unknown>)
      : {};
  cfg.PreferredCores = { ...existingCores, ...(opts.cores ?? {}) };
  fs.writeFileSync(opts.finalCfgPath, JSON.stringify(cfg, null, 2), "utf8");
}

export class BizhawkLauncher {
  private readonly deps: Required<LauncherDeps>;
  private child: SpawnedProcess | null = null;
  private rom: string | null = null;
  private exe: string | null = null;
  private cores: Record<string, string> | null = null;
  private tempFiles: string[] = [];

  constructor(deps: LauncherDeps = {}) {
    this.deps = {
      spawn: deps.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: "ignore", detached: false })),
      generateConfig: deps.generateConfig ?? generateBizhawkConfig,
      existsSync: deps.existsSync ?? fs.existsSync,
      rmSync: deps.rmSync ?? fs.rmSync,
    };
  }

  private isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  private removeFiles(files: readonly string[]): void {
    for (const file of files) {
      try {
        this.deps.rmSync(file, { force: true });
      } catch {
        // Ignore cleanup failures for temporary config files.
      }
    }
  }

  private cleanupTempAndReset(): void {
    const files = this.tempFiles;
    this.tempFiles = [];
    this.child = null;
    this.rom = null;
    this.exe = null;
    this.cores = null;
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
    const tempFiles: string[] = [];
    const cfgArg: string[] = [];

    let child: SpawnedProcess;
    try {
      if (hasCores) {
        const id = crypto.randomUUID();
        const baseCfgPath = path.join(os.tmpdir(), `bizhawk-mcp-base-${id}.ini`);
        const finalCfgPath = path.join(os.tmpdir(), `bizhawk-mcp-cfg-${id}.ini`);
        tempFiles.push(baseCfgPath, finalCfgPath);
        this.deps.generateConfig({
          exe,
          baseCfgPath,
          finalCfgPath,
          cores: opts.cores,
        });
        cfgArg.push(`--config=${finalCfgPath}`);
      }

      const args = [
        ...cfgArg,
        `--socket_ip=${opts.host}`,
        `--socket_port=${opts.port}`,
        `--lua=${opts.luaPath}`,
        ...(opts.movie ? [`--movie=${opts.movie}`] : []),
        opts.rom,
      ];

      child = this.deps.spawn(exe, args);
    } catch (err) {
      this.removeFiles(tempFiles);
      throw err;
    }

    this.child = child;
    this.rom = opts.rom;
    this.exe = exe;
    this.cores = hasCores ? { ...opts.cores } : null;
    this.tempFiles = tempFiles;

    child.once("exit", () => {
      if (this.child === child) {
        this.cleanupTempAndReset();
      }
    });

    return this.status();
  }

  stop(): { stopped: boolean; pid: number | null } {
    if (!this.isRunning()) {
      this.cleanupTempAndReset();
      return { stopped: false, pid: null };
    }

    const child = this.child!;
    const pid = child.pid ?? null;
    try {
      child.kill();
    } catch {
      // Ignore kill errors if the process already exited.
    }
    this.cleanupTempAndReset();
    return { stopped: true, pid };
  }

  restart(opts: LaunchOptions): LauncherStatus {
    this.stop();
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
      };
    }
    return {
      running: true,
      pid: this.child!.pid ?? null,
      rom: this.rom,
      exe: this.exe,
      cores: this.cores ? { ...this.cores } : null,
    };
  }
}
