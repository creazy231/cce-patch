/**
 * The Visual Studio Marketplace, as VS Code itself uses it: which Claude Code version is the
 * newest one an editor could install, and its VSIX.
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { compareVersions } from "../../patch.ts";

const QUERY_URL = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";
const PACKAGE_URL = "https://marketplace.visualstudio.com/_apis/public/gallery/publishers/anthropic/vsextensions/claude-code";
const UNZIP = "/usr/bin/unzip";
// IncludeVersions | IncludeVersionProperties: every version with its platform, engine and pre-release flag.
const QUERY_FLAGS = 17;

export interface MarketVersion {
  version: string;
  engine?: string;
}

/** The x.y.z of a version string, without a suffix such as `-insider`. */
function triple(version: string): number[] | undefined {
  const m = version.match(/^\s*(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function atLeast(a: number[], b: number[]): boolean {
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) >= 0;
}

/**
 * Whether an editor of version `editorVersion` can run an extension whose `engines.vscode` is
 * `range`. Knows `^x.y.z`, `>=x.y.z` and `*`; anything else, or an unknown editor version,
 * doesn't block an update (VS Code checks it again when it installs).
 */
export function satisfiesEngine(range: string | undefined, editorVersion: string): boolean {
  const editor = triple(editorVersion);
  if (!range || !editor) return true;
  const r = range.trim();
  if (r === "*") return true;
  const caret = r.match(/^\^(\d+\.\d+\.\d+)$/);
  if (caret) {
    const min = triple(caret[1])!;
    return editor[0] === min[0] && atLeast(editor, min);
  }
  const ge = r.match(/^>=\s*(\d+\.\d+\.\d+)$/);
  if (ge) return atLeast(editor, triple(ge[1])!);
  return true;
}

/** The newest stable version for `platform` (or for every platform) that `editorVersion` can run. */
export function pickLatest(json: unknown, platform: string, editorVersion: string): MarketVersion | undefined {
  const versions = (json as any)?.results?.[0]?.extensions?.[0]?.versions;
  if (!Array.isArray(versions)) return undefined;
  const candidates: MarketVersion[] = [];
  for (const v of versions) {
    if (typeof v?.version !== "string" || !triple(v.version)) continue;
    if (v.targetPlatform && v.targetPlatform !== platform && v.targetPlatform !== "universal") continue;
    const props: { key: string; value: string }[] = Array.isArray(v.properties) ? v.properties : [];
    const prop = (key: string) => props.find((p) => p?.key === key)?.value;
    if (prop("Microsoft.VisualStudio.Code.PreRelease") === "true") continue;
    const engine = prop("Microsoft.VisualStudio.Code.Engine");
    if (!satisfiesEngine(engine, editorVersion)) continue;
    candidates.push(engine === undefined ? { version: v.version } : { version: v.version, engine });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0];
}

/** Asks the Marketplace for Claude Code's newest version that fits `platform` and the editor. */
export async function latestVersion(platform: string, editorVersion: string, fetchFn: typeof fetch = fetch): Promise<MarketVersion | undefined> {
  const res = await fetchFn(QUERY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json;api-version=7.2-preview.1" },
    body: JSON.stringify({
      filters: [{ criteria: [{ filterType: 7, value: "anthropic.claude-code" }], pageNumber: 1, pageSize: 1 }],
      flags: QUERY_FLAGS,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Marketplace query failed: HTTP ${res.status}`);
  return pickLatest(await res.json(), platform, editorVersion);
}

/** The `extension/package.json` of a VSIX: who made it and which version it is. Throws for anything that isn't one. */
export function vsixManifest(vsix: string): { publisher: string; name: string; version: string } {
  const out = spawnSync(UNZIP, ["-p", vsix, "extension/package.json"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`not a VSIX: ${vsix} (${(out.stderr || out.stdout || "").trim().split("\n")[0]})`);
  const pkg = JSON.parse(out.stdout);
  return { publisher: String(pkg.publisher), name: String(pkg.name), version: String(pkg.version) };
}

function checkVsix(vsix: string, version: string): void {
  const m = vsixManifest(vsix);
  if (m.publisher.toLowerCase() !== "anthropic" || m.name !== "claude-code") throw new Error(`the VSIX is ${m.publisher}.${m.name}, not anthropic.claude-code`);
  if (m.version !== version) throw new Error(`the VSIX is version ${m.version}, not ${version}`);
}

/**
 * Downloads Claude Code `version` for `platform` into `dir` and returns its path. The bytes go to
 * a `.part` file first and get their final name only once the VSIX checks out, so a download that
 * broke off is never mistaken for a VSIX. A valid file that is already there is reused.
 */
export async function downloadVsix(version: string, platform: string, dir: string, fetchFn: typeof fetch = fetch): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `anthropic.claude-code-${version}-${platform}.vsix`);
  if (existsSync(file)) {
    try {
      checkVsix(file, version);
      return file;
    } catch {
      rmSync(file, { force: true });
    }
  }
  const part = `${file}.part`;
  try {
    const res = await fetchFn(`${PACKAGE_URL}/${version}/vspackage?targetPlatform=${platform}`, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!res.ok) throw new Error(`download of ${version} failed: HTTP ${res.status}`);
    writeFileSync(part, new Uint8Array(await res.arrayBuffer()));
    checkVsix(part, version);
    renameSync(part, file);
    return file;
  } finally {
    rmSync(part, { force: true });
  }
}
