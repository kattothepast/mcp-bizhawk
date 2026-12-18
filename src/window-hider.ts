import { spawn } from "node:child_process";

export const DEFAULT_HIDE_DURATION_MS = 5_000;
export const DEFAULT_HIDE_POLL_MS = 100;

export const USER32_SHOW_WINDOW_PS =
  "if (-not ('BizhawkWin32' -as [type])) { " +
  "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; " +
  "public static class BizhawkWin32 { [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); }' " +
  "}";

export interface WindowHiderHandle {
  stop(): void;
}

export type WindowHiderFn = (pid: number) => WindowHiderHandle;

export function buildHideWindowScript(
  pid: number,
  durationMs: number = DEFAULT_HIDE_DURATION_MS,
  pollMs: number = DEFAULT_HIDE_POLL_MS,
): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`pid must be a positive integer (got ${String(pid)})`);
  }
  const safeDuration = Math.max(0, Math.floor(durationMs));
  const safePoll = Math.max(10, Math.floor(pollMs));
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    USER32_SHOW_WINDOW_PS,
    `$deadline = [DateTime]::UtcNow.AddMilliseconds(${safeDuration})`,
    "while ([DateTime]::UtcNow -lt $deadline) {",
    `  $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    "  if ($null -eq $p) { break }",
    "  try { if ($p.HasExited) { break }; $p.Refresh(); if ($p.HasExited) { break } } catch { break }",
    "  $hwnd = $p.MainWindowHandle",
    "  if ($hwnd -ne [IntPtr]::Zero) { [void][BizhawkWin32]::ShowWindow($hwnd, 0) }",
    `  Start-Sleep -Milliseconds ${safePoll}`,
    "}",
  ].join("; ");
}

export function hideMainWindow(pid: number): WindowHiderHandle {
  if (process.platform !== "win32") {
    return { stop() {} };
  }
  const script = buildHideWindowScript(pid);
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
    { stdio: "ignore", detached: false, windowsHide: true },
  );
  child.on("error", () => {
    // Ignore spawn errors; callers cannot catch async EventEmitter errors here.
  });
  return {
    stop() {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill();
        }
      } catch {
        // Ignore kill errors if the helper already exited.
      }
    },
  };
}
