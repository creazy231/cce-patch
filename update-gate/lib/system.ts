/**
 * The gate's two links to the rest of the Mac: whether the patcher is committed (git), and
 * macOS notifications. Tools by absolute path: under launchd, PATH is /usr/bin:/bin:/usr/sbin:/sbin.
 */
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const GIT = "/usr/bin/git";
const OSASCRIPT = "/usr/bin/osascript";

/** What the patch is made of: a change here can change what the gate installs. Tests, the phone app and docs aren't. */
const PATCHER = ["patch.ts", "remote-bridge", "claude-commit/install.ts", "update-gate"];
const NOT_PATCHER = ["remote-bridge/test", "update-gate/test"];
const PATHSPECS = [...PATCHER, ...NOT_PATCHER.map((p) => `:(exclude)${p}`)];

function patcherFiles(repo: string): string[] {
  const out: string[] = [];
  const walk = (path: string) => {
    if (!existsSync(path)) return;
    const rel = relative(repo, path);
    if (NOT_PATCHER.includes(rel) || rel.split("/").includes("node_modules")) return;
    if (statSync(path).isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
    else if (/\.(ts|js|json)$/.test(path)) out.push(path);
  };
  for (const p of PATCHER) walk(join(repo, p));
  return out;
}

function contentHash(repo: string): string {
  const hash = createHash("sha256");
  for (const file of patcherFiles(repo)) hash.update(relative(repo, file)).update("\0").update(readFileSync(file)).update("\0");
  return hash.digest("hex");
}

export interface PatcherStatus {
  clean: boolean;
  /** The patcher files that aren't committed. */
  dirty: string[];
  /** The last commit that touched the patcher, or a hash of its files outside git. */
  fingerprint: string;
  /** Why it couldn't be told (git failed); not clean then. */
  error?: string;
}

/**
 * Whether the patcher's files are committed, and its fingerprint. The gate patches nothing with a
 * half-edited patcher, so a git that fails (say, an Xcode license not yet accepted) keeps it
 * waiting too. Outside a git checkout it counts as clean, fingerprinted by the files' contents.
 */
export function patcherStatus(repo: string, gitBin = GIT): PatcherStatus {
  if (!existsSync(join(repo, ".git"))) return { clean: true, dirty: [], fingerprint: contentHash(repo) };
  const git = (...args: string[]) => spawnSync(gitBin, ["-C", repo, ...args], { encoding: "utf8", timeout: 60_000 });
  const status = git("status", "--porcelain", "--untracked-files=all", "--", ...PATHSPECS);
  if (status.status !== 0 || status.error) {
    const said = `${status.stderr ?? ""}${status.stdout ?? ""}`.trim().split("\n")[0] || status.error?.message || `exit code ${status.status}`;
    return { clean: false, dirty: [], fingerprint: "", error: `git status failed: ${said}` };
  }
  const dirty = status.stdout.split("\n").filter(Boolean).map((line) => line.slice(3).replace(/^.* -> /, ""));
  const last = git("log", "-1", "--format=%H", "--", ...PATHSPECS).stdout?.trim();
  return { clean: dirty.length === 0, dirty, fingerprint: last || contentHash(repo) };
}

const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** A macOS notification titled "Claude Code". Never throws: a notification that can't be shown is only missing. */
export function notify(subtitle: string, message: string, runner: (cmd: string, args: string[]) => void = defaultRunner): void {
  try {
    runner(OSASCRIPT, ["-e", `display notification ${quote(message)} with title "Claude Code" subtitle ${quote(subtitle)}`]);
  } catch {}
}

function defaultRunner(cmd: string, args: string[]): void {
  spawnSync(cmd, args, { stdio: "ignore", timeout: 15_000 });
}

/** The verify lines and smoke checks, as the features a person knows them by. */
const FEATURES: [RegExp, string][] = [
  [/^status dot|^status dots/, "Status-Punkte"],
  [/^sessions-always-open|^isOpen forced|^sessions list|^panel docked/, "Sessions-Panel"],
  [/^panel styled|^panel look|^new look card/, "Panel-Layout"],
  [/^panel resize/, "Panel-Breite"],
  [/^keyboard answers/, "Antworten per Tastatur"],
  [/^clicks outside/, "Klicks im Chat"],
  [/^current file\/selection/, "Auswahl nicht mitschicken"],
  [/^drafts/, "Entwürfe pro Session"],
  [/^CLI runs at effort|^effort picker/, "Effort max"],
  [/^remote bridge|^Connection/, "Handy-Fernsteuerung"],
  [/^webview starts|^no new errors|parses$/, "Webview startet nicht"],
];

/** "Status-Punkte, Panel-Layout": each feature once, in the order of the lines; unknown lines as they are. */
export function featureNames(failed: string[]): string {
  const names: string[] = [];
  for (const line of failed) {
    const name = FEATURES.find(([re]) => re.test(line))?.[1] ?? line;
    if (!names.includes(name)) names.push(name);
  }
  return names.join(", ");
}
