/**
 * The editors the gate looks after: VS Code Insiders and VS Code, the two that install Claude Code
 * from the Visual Studio Marketplace. (Cursor and VSCodium use Open VSX; `patch.ts` patches them.)
 */
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";
import { activeExtensionDir, isClaudeCodeFolder } from "../../patch.ts";
import { isComplete, isPatched } from "./check.ts";

export interface GatedEditor {
  key: string;
  label: string;
  extDir: string;
  /** The editor's command-line tool (`…/Contents/Resources/app/bin/code`). */
  cli?: string;
  /** Put before the CLI's own arguments (an isolated `--extensions-dir`, in tests). */
  cliArgs: string[];
  /** The editor's version, for the extension's engine range. */
  appVersion?: string;
}

export interface Installed {
  dir: string;
  version: string;
  /** Installed from a VSIX with the CLI: VS Code doesn't update it by itself. */
  pinned: boolean;
  patched: boolean;
  /** Patched with the phone remote (`cce-remote/`). */
  remote: boolean;
  /** Its entry in `extensions.json`, as VS Code wrote it: a rollback puts it back (`reinstate`). */
  entry?: unknown;
}

const GATED = [
  { key: "insiders", label: "VS Code Insiders", dataDir: ".vscode-insiders", app: "Visual Studio Code - Insiders.app" },
  { key: "code", label: "VS Code", dataDir: ".vscode", app: "Visual Studio Code.app" },
];

export function gatedEditors(home = homedir(), appDirs = ["/Applications", join(homedir(), "Applications")]): GatedEditor[] {
  const editors: GatedEditor[] = [];
  for (const g of GATED) {
    const app = appDirs.map((d) => join(d, g.app)).find((p) => existsSync(p));
    const cli = app && join(app, "Contents", "Resources", "app", "bin", "code");
    if (!cli || !existsSync(cli)) continue;
    let appVersion: string | undefined;
    try {
      appVersion = JSON.parse(readFileSync(join(app, "Contents", "Resources", "app", "product.json"), "utf8")).version;
    } catch {}
    editors.push({ key: g.key, label: g.label, extDir: join(home, g.dataDir, "extensions"), cli, cliArgs: [], appVersion });
  }
  return editors;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function installed(e: GatedEditor): Installed | undefined {
  const dir = activeExtensionDir(e.extDir);
  if (!dir) return undefined;
  const pkg = readJson(join(dir, "package.json")) as { version?: string } | undefined;
  const version = pkg?.version ?? basename(dir).match(/(\d+\.\d+\.\d+)/)?.[1] ?? "0.0.0";
  const entry = entryOf(readJson(join(e.extDir, "extensions.json")), dir);
  return { dir, version, pinned: entry?.metadata?.pinned === true, patched: isPatched(dir), remote: existsSync(join(dir, "cce-remote")), entry };
}

const folderOf = (x: any) => x?.relativeLocation ?? basename(String(x?.location?.path ?? ""));
const isClaude = (x: any) => String(x?.identifier?.id ?? "").toLowerCase() === "anthropic.claude-code";

/** The folder's own entry in `extensions.json`, where VS Code keeps an extension's metadata. */
function entryOf(listed: unknown, dir: string): any {
  return Array.isArray(listed) ? listed.find((x) => folderOf(x) === basename(dir)) : undefined;
}

/** Gives `file` its new content by a rename, as a whole: VS Code never reads half of it. */
function writeWhole(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

function setPin(e: GatedEditor, dir: string, pinned: boolean): boolean {
  const file = join(e.extDir, "extensions.json");
  const listed = readJson(file);
  const entry = entryOf(listed, dir);
  if (!entry || (entry.metadata?.pinned === true) === pinned) return false;
  entry.metadata = { ...(entry.metadata ?? {}), pinned };
  writeWhole(file, JSON.stringify(listed));
  return true;
}

/**
 * Pins the installed copy where it is: `metadata.pinned` on its entry in `extensions.json`, the
 * flag VS Code sets itself for "Install Specific Version…" and for a VSIX, and then doesn't
 * update past. The folder isn't touched: open windows run Claude Code from it. (Reinstalling the
 * same version from its VSIX pins too, but the CLI deletes the folder it replaces.) True when it
 * was changed.
 */
export function pinInstalled(e: GatedEditor, dir: string): boolean {
  return setPin(e, dir, true);
}

/** Takes the pin off again (`uninstall-agent`, `patch.ts --revert`): VS Code updates it by itself. True when it was changed. */
export function unpinInstalled(e: GatedEditor, dir: string): boolean {
  return setPin(e, dir, false);
}

function readObsolete(extDir: string): Record<string, unknown> {
  const raw = readJson(join(extDir, ".obsolete"));
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/**
 * A rollback in place: `dir`, the good version's folder, becomes the installed Claude Code again.
 * `entry` is its entry in `extensions.json` as VS Code wrote it, saved while it was installed; it
 * goes back in place of the Claude Code entry there, pinned. VS Code deletes a folder it replaced
 * only at its next start (it lists it in `.obsolete`), and until they reload, open windows still
 * run the good version from it: nothing is extracted or deleted. Written so that a run stopped
 * halfway leaves a working editor: first the folder comes off `.obsolete`, then the entry goes
 * back, then the other Claude Code folders go on `.obsolete`. False, with nothing written, when the
 * folder is gone or incomplete, the entry isn't Claude Code's for this folder, or `extensions.json`
 * lists no Claude Code (uninstalled meanwhile).
 */
export function reinstate(e: GatedEditor, dir: string, entry: unknown): boolean {
  if (!isComplete(dir) || !isClaude(entry) || folderOf(entry) !== basename(dir)) return false;
  const file = join(e.extDir, "extensions.json");
  const listed = readJson(file);
  if (!Array.isArray(listed)) return false;
  const at = listed.findIndex(isClaude);
  if (at === -1) return false;

  unobsolete(e.extDir, dir);
  const saved = entry as Record<string, any>;
  const next = listed.filter((x) => !isClaude(x));
  next.splice(at, 0, { ...saved, metadata: { ...(saved.metadata ?? {}), pinned: true } });
  writeWhole(file, JSON.stringify(next));
  markObsolete(e.extDir, dir);
  return true;
}

export type Runner = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeout: number }) => { status: number | null; stdout: string; stderr: string; error?: Error };

const spawnRunner: Runner = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", env: opts.env, timeout: opts.timeout });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
};

/**
 * Installs a VSIX with the editor's CLI, which marks it pinned. The environment is a clean one: run
 * from a VS Code terminal, `VSCODE_IPC_HOOK_CLI` would hand the install to that window, and
 * `ELECTRON_RUN_AS_NODE` would turn the CLI into plain Node.
 */
export function installVsix(e: GatedEditor, vsix: string, run: Runner = spawnRunner): void {
  if (!e.cli) throw new Error(`${e.label}: no command-line tool`);
  const env = { HOME: process.env.HOME ?? homedir(), USER: process.env.USER ?? "", LANG: process.env.LANG ?? "en_US.UTF-8", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const r = run(e.cli, [...e.cliArgs, "--install-extension", vsix, "--force"], { env, timeout: 10 * 60_000 });
  if (r.status !== 0) {
    const said = `${r.stdout}${r.stderr}`.trim().split("\n").filter((l) => !/DeprecationWarning|--trace-deprecation/.test(l)).slice(-3).join(" ");
    throw new Error(`installing ${basename(vsix)} into ${e.label} failed: ${said || r.error?.message || `exit code ${r.status}`}`);
  }
}

/** Takes the folder off `.obsolete`, where VS Code would delete it at its next start; true when it was on. */
export function unobsolete(extDir: string, dir: string): boolean {
  const obsolete = readObsolete(extDir);
  if (!obsolete[basename(dir)]) return false;
  delete obsolete[basename(dir)];
  writeWhole(join(extDir, ".obsolete"), JSON.stringify(obsolete));
  return true;
}

/**
 * Lists the other Claude Code folders in `.obsolete`, as VS Code does after its own updates: it
 * deletes them at its next start, when no window runs them anymore. The CLI leaves them behind.
 */
export function markObsolete(extDir: string, keepDir: string): void {
  const obsolete = readObsolete(extDir);
  let changed = false;
  for (const folder of readdirSync(extDir)) {
    if (!isClaudeCodeFolder(folder) || folder === basename(keepDir) || obsolete[folder]) continue;
    obsolete[folder] = true;
    changed = true;
  }
  if (changed) writeWhole(join(extDir, ".obsolete"), JSON.stringify(obsolete));
}

/** Waits (2 s steps, up to `timeoutMs`) until the folder has what the patch needs. */
export async function waitComplete(dir: string, timeoutMs = 60_000, sleep: (ms: number) => Promise<unknown> = Bun.sleep): Promise<boolean> {
  for (let waited = 0; ; waited += 2000) {
    if (isComplete(dir)) return true;
    if (waited >= timeoutMs) return false;
    await sleep(2000);
  }
}
