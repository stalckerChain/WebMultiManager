'use strict';

/**
 * Process utilities for browser runtime.
 * Extracted from src/api/browser.js to keep router thin.
 */

const { spawn } = require('child_process');

/**
 * Encode a script to PowerShell Base64 (UTF-16LE).
 * @param {string} script
 * @returns {string}
 */
function toPSEncoded(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Run a PowerShell script and return stdout/stderr.
 * @param {string} script
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function runPowerShellScript(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', toPSEncoded(script),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`PowerShell exited with code ${code}: ${stderr || 'unknown error'}`));
    });
  });
}

/**
 * Find a window handle by PID (Windows only).
 * @param {number} targetPid
 * @returns {Promise<string|null>}
 */
async function findWindowByPid(targetPid) {
  if (process.platform !== 'win32') return null;
  const ps = `Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinFind {
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
}
"@
$found = $null
[WinFind]::EnumWindows({
    param($hWnd, $lParam)
    if ([WinFind]::IsWindowVisible($hWnd)) {
        $len = [WinFind]::GetWindowTextLength($hWnd)
        if ($len -gt 0) {
            $pid = 0
            [WinFind]::GetWindowThreadProcessId($hWnd, [ref]$pid) | Out-Null
            if ($pid -eq ${targetPid}) {
                $found = [string]$hWnd.ToInt64()
            }
        }
    }
    return $true
})
if ($found) { $found }
`;
  try {
    const { stdout } = await runPowerShellScript(ps);
    const result = stdout.trim();
    return result || null;
  } catch {
    return null;
  }
}

module.exports = {
  toPSEncoded,
  runPowerShellScript,
  findWindowByPid,
};
