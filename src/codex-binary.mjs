import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { isShimFile, resolveRealCodex } from "./codex-shim.mjs";
import { discoveryDisabled } from "./discovery-mode.mjs";
import { commandOnPath, preferSpawnablePath, spawnableCommand } from "./spawnable-command.mjs";

export { preferSpawnablePath, spawnableCommand };

let desktopPackageLookup;

// Store updates can register a new desktop build before the per-user
// extracted CLI cache changes. Use the registered official package first,
// and refresh the result periodically without blocking every account poll.
function registeredCodexDesktopCli() {
  if (process.platform !== "win32") return undefined;
  if (desktopPackageLookup && Date.now() < desktopPackageLookup.expires) {
    return desktopPackageLookup.binary;
  }
  let binary;
  try {
    const shell = path.join(process.env.SystemRoot || "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const command = [
      "Get-AppxPackage -Name OpenAI.Codex",
      "Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' }",
      "Sort-Object -Property Version -Descending",
      "Select-Object -First 1 -ExpandProperty InstallLocation",
    ].join(" | ");
    const root = execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 4096,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (path.isAbsolute(root)) {
      const candidate = path.join(root, "app", "resources", "codex.exe");
      if (existsSync(candidate)) binary = candidate;
    }
  } catch {
    // Older/non-Store installations still use the extracted CLI or PATH.
  }
  desktopPackageLookup = { binary, expires: Date.now() + 60_000 };
  return binary;
}

// The ChatGPT/Codex desktop app bundles its CLI under a version-hashed
// directory, e.g. %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe. That hash
// changes on every app update, so scan for the newest installed version
// instead of pinning a single path.
function desktopAppBundledCodex() {
  if (process.platform !== "win32") return undefined;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const binDir = path.join(localAppData, "OpenAI", "Codex", "bin");
  if (!existsSync(binDir)) return undefined;
  try {
    return readdirSync(binDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(binDir, entry.name, "codex.exe"))
      .filter((candidate) => existsSync(candidate))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  } catch {
    return undefined;
  }
}

function* candidates(findRegisteredDesktop) {
  const localAppData = process.env.LOCALAPPDATA;
  yield* [
    process.env.CODEX_BIN,
    process.env.CODEX_INSTALL_DIR &&
      path.join(
        process.env.CODEX_INSTALL_DIR,
        process.platform === "win32" ? "codex.exe" : "codex",
      ),
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    localAppData && path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
    localAppData && path.join(localAppData, "Programs", "Codex", "resources", "codex.exe"),
    localAppData && path.join(localAppData, "Programs", "Codex", "resources", "app", "bin", "codex.exe"),
  ].filter(Boolean);
  const registeredDesktop = findRegisteredDesktop();
  if (registeredDesktop) yield registeredDesktop;
  yield* [
    desktopAppBundledCodex(),
    // Respect the active CLI before legacy global installs. Desktop updates
    // can introduce settings that an older npm CLI cannot parse.
    commandOnPath("codex"),
    path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "codex.exe" : "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ].filter(Boolean);
}

// The router must never resolve `codex` to the shim it installs in front of it.
//
// The shim's job is to guarantee the router is listening before Codex starts,
// so it runs `control service start` when it finds the router down. Reaching it
// from inside the router turns that into a loop: the tray polls
// `control account` every 30 seconds, that spawns Codex through this function,
// and the shim revives the router the tray just stopped -- forever.
//
// Both resolution paths need the filter, not just PATH. `~/.local/bin` is a
// candidate below *and* a directory `chooseShimDirectory` may install into,
// because it restricts itself to the home directory.
export function findCodexBinary({ findRegisteredDesktop = registeredCodexDesktopCli } = {}) {
  for (const candidate of candidates(findRegisteredDesktop)) {
    if (existsSync(candidate) && !isShimFile(candidate)) return candidate;
  }
  // Never the raw first line of the finder: on Windows that is the
  // extensionless npm shim, which Node cannot spawn. See spawnable-command.mjs.
  const found = commandOnPath("codex");
  if (found && !isShimFile(found)) return found;
  // The finder landed on our own shim, so walk past it to the real Codex the
  // shim itself execs. When there is none, report none: handing back the shim
  // would rebuild the loop this filter exists to break.
  return resolveRealCodex()?.file;
}

export function requireCodexBinary() {
  const binary = findCodexBinary();
  if (!binary) {
    throw new Error(
      "The Codex binary was not found. Install Codex or set CODEX_BIN to its CLI binary.",
    );
  }
  return binary;
}

export function runCodex(args, options = {}) {
  const target = spawnableCommand(requireCodexBinary(), args);
  return execFileSync(target.command, target.args, {
    windowsHide: true,
    ...target.options,
    ...options,
  });
}

// The version tells catalog code whether a cached native capture came from
// the currently installed build. Undefined means "could not ask", which
// callers must treat as unknown rather than as a mismatch.
export function codexVersion() {
  try {
    const output = runCodex(["--version"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.trim() || undefined;
  } catch {
    return undefined;
  }
}

// Failing to *run* Codex is not evidence that the user is signed out. The two
// used to be indistinguishable, so one Windows spawn error silently stripped
// every native model from the catalog. Report the reason so callers can refuse
// to act on an unknown instead of treating it as a definite "logged out".
export function codexAuthStatus() {
  // `codex login status` is a credential probe, so --no-discovery skips the
  // spawn entirely. The distinct reason keeps this apart from "probe-failed":
  // the catalog treats it like a deliberate signed-out answer (publish no
  // native models) instead of refusing to rebuild.
  if (discoveryDisabled()) {
    return { authenticated: false, reason: "discovery-disabled" };
  }
  const binary = findCodexBinary();
  if (!binary) return { authenticated: false, reason: "codex-not-found" };
  try {
    // Inside the try: a path this module refuses to hand to a shell is a probe
    // that could not run, which is the "unknown" this function exists to
    // report -- not an exception for every caller to learn to expect.
    const target = spawnableCommand(binary, ["login", "status"]);
    execFileSync(target.command, target.args, {
      ...target.options,
      timeout: 10_000,
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { authenticated: true, reason: "authenticated", binary };
  } catch (error) {
    // Configuration errors also exit nonzero. Only the explicit CLI signed-out
    // response is evidence that native models should disappear. Keep captured
    // diagnostics local: they may contain private configuration values.
    const output = [error?.stdout, error?.stderr]
      .map((value) => String(value || "").trim()).filter(Boolean).join("\n");
    const probeFailed = error?.status !== 1 || output !== "Not logged in";
    return {
      authenticated: false,
      reason: probeFailed ? "probe-failed" : "signed-out",
      binary,
      ...(probeFailed ? { code: error?.code || `exit-${error?.status ?? "unknown"}` } : {}),
    };
  }
}

export function codexIsAuthenticated() {
  return codexAuthStatus().authenticated;
}
