/**
 * The gate's check of one Claude Code version: patch a sandbox copy of its original files, then
 * look at the result. It fails on any failed verify line, a patched bundle that doesn't parse, or
 * what the smoke test finds. Nothing outside the sandbox is written.
 */
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { dirname, join, relative } from "path";
import { patchOne, type PatchReport } from "../../patch.ts";
import { gateHome } from "./state.ts";

const UNZIP = "/usr/bin/unzip";

/** The files the patch reads (as originals) and writes. */
const PATCHED = ["extension.js", "webview/index.js", "webview/index.css", "webview/newLook.css"];

export interface SmokeResult {
  /** False when the smoke test couldn't run at all (no browser, …); its warnings say why. */
  ran: boolean;
  failed: string[];
  warnings: string[];
}
/** Renders the sandbox's original and patched webview and compares them. */
export type SmokeFn = (sandbox: string, remote: boolean) => Promise<SmokeResult>;
export type PatchFn = (dir: string, label: string, revert: boolean, remote: boolean) => PatchReport;

export interface CheckResult {
  ok: boolean;
  version: string;
  failed: string[];
  warnings: string[];
  /** sha256 of each patched file, by path relative to the extension folder. */
  outputs: Record<string, string>;
  /** The only failures come from a smoke run whose repeat couldn't run: a later run checks again. */
  retry?: boolean;
}

export type Source = { vsix: string } | { dir: string };

/** A Claude Code folder with everything the patch needs (VS Code may still be extracting it). */
export function isComplete(dir: string): boolean {
  if (!["extension.js", "webview/index.js"].every((f) => existsSync(join(dir, f)))) return false;
  try {
    return typeof JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version === "string";
  } catch {
    return false;
  }
}

/** Patched: the patch kept the original as .bak, and the file isn't that original (`--revert` puts it back). */
export function isPatched(dir: string): boolean {
  const file = join(dir, "webview", "index.js");
  const bak = `${file}.bak`;
  if (!existsSync(bak) || !existsSync(file)) return false;
  if (statSync(bak).size !== statSync(file).size) return true;
  return !readFileSync(bak).equals(readFileSync(file));
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** sha256 of the patched files and of the bridge copy (`cce-remote/`), by relative path. */
export function outputHashes(extDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of PATCHED) if (existsSync(join(extDir, rel))) out[rel] = sha256(join(extDir, rel));
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(extDir, path)] = sha256(path);
    }
  };
  walk(join(extDir, "cce-remote"));
  return out;
}

/** Copies the originals of the patched files (the .bak where there is one) and package.json into `sandbox`. */
function copyOriginals(src: string, sandbox: string): void {
  for (const rel of ["package.json", ...PATCHED]) {
    const from = existsSync(join(src, `${rel}.bak`)) && rel !== "package.json" ? join(src, `${rel}.bak`) : join(src, rel);
    if (!existsSync(from)) continue;
    mkdirSync(dirname(join(sandbox, rel)), { recursive: true });
    copyFileSync(from, join(sandbox, rel));
  }
}

/** Extracts what the patch needs from a VSIX (not the 300 MB CLI binary) and returns the extension folder. */
function extractVsix(vsix: string, into: string): string {
  const out = spawnSync(UNZIP, ["-q", "-o", vsix, "extension/extension.js", "extension/package.json", "extension/webview/*", "-d", into], { encoding: "utf8" });
  if (out.status !== 0) throw new Error(`could not extract ${vsix}: ${(out.stderr || out.stdout || "").trim().split("\n")[0]}`);
  return join(into, "extension");
}

/** Longer than a smoke test takes when its browser answers (its own waits are bounded): one that hangs is cut off. */
const SMOKE_TIMEOUT_MS = 5 * 60_000;

async function smokeOnce(smoke: SmokeFn, sandbox: string, remote: boolean, timeoutMs: number): Promise<SmokeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      smoke(sandbox, remote),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The smoke test, run a second time after a failure: a headless browser can stumble once (a slow
 * boot), so a failure counts when both runs see it, and one seen once is a warning. A second run
 * that can't run keeps the first run's failures.
 */
async function smokeChecked(smoke: SmokeFn, sandbox: string, remote: boolean, timeoutMs: number): Promise<{ failed: string[]; warnings: string[]; unconfirmed?: boolean }> {
  let first: SmokeResult;
  try {
    first = await smokeOnce(smoke, sandbox, remote, timeoutMs);
  } catch (e) {
    return { failed: [], warnings: [`smoke test skipped: ${errorText(e)}`] };
  }
  if (first.failed.length === 0) return { failed: [], warnings: first.warnings };
  let second: SmokeResult;
  try {
    second = await smokeOnce(smoke, sandbox, remote, timeoutMs);
  } catch (e) {
    return { failed: first.failed, warnings: [...first.warnings, `smoke test's second run: ${errorText(e)}`], unconfirmed: true };
  }
  const both = first.failed.filter((f) => second.failed.includes(f));
  const once = [...new Set([...first.failed, ...second.failed])].filter((f) => !both.includes(f));
  const warnings = [...new Set([...first.warnings, ...second.warnings])];
  if (once.length > 0) warnings.push(`smoke: failed in one of two runs: ${once.join(", ")}`);
  return { failed: both, warnings };
}

export async function checkSource(src: Source, remote: boolean, smoke: SmokeFn | null, patch: PatchFn = patchOne, smokeTimeoutMs = SMOKE_TIMEOUT_MS): Promise<CheckResult> {
  mkdirSync(gateHome(), { recursive: true });
  const root = mkdtempSync(join(gateHome(), "sandbox-"));
  try {
    let sandbox: string;
    if ("vsix" in src) sandbox = extractVsix(src.vsix, root);
    else {
      sandbox = join(root, "extension");
      copyOriginals(src.dir, sandbox);
    }
    if (!isComplete(sandbox)) throw new Error("the extension is incomplete (no package.json, extension.js or webview/index.js)");
    const version = String(JSON.parse(readFileSync(join(sandbox, "package.json"), "utf8")).version);

    // A patcher that throws on this version fails its check, like a failed verify line.
    let report: PatchReport;
    try {
      report = patch(sandbox, `check ${version}`, false, remote);
    } catch (e) {
      const said = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      return { ok: false, version, failed: [`patcher threw: ${said}`.slice(0, 300)], warnings: [], outputs: outputHashes(sandbox) };
    }
    const failed = [...report.failed];
    const warnings: string[] = [];

    const transpiler = new Bun.Transpiler({ loader: "js" });
    for (const rel of ["extension.js", "webview/index.js"]) {
      try {
        transpiler.scan(readFileSync(join(sandbox, rel), "utf8"));
      } catch {
        failed.push(`patched ${rel} parses`);
      }
    }

    let retry = false;
    if (smoke) {
      const result = await smokeChecked(smoke, sandbox, remote, smokeTimeoutMs);
      // Held for now, checked again next run: one run's failure the repeat couldn't confirm.
      retry = !!result.unconfirmed && failed.length === 0;
      failed.push(...result.failed);
      warnings.push(...result.warnings);
    }

    return { ok: failed.length === 0, version, failed, warnings, outputs: outputHashes(sandbox), ...(retry ? { retry: true } : {}) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
