/**
 * What the update gate remembers between runs (`~/.cce-patch/update-gate.json`), the lock that
 * keeps two runs apart, and the VSIX cache. `CCE_PATCH_HOME` moves all of it (tests).
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { compareVersions } from "../../patch.ts";

export function gateHome(): string {
  return process.env.CCE_PATCH_HOME || join(homedir(), ".cce-patch");
}
export const stateFile = () => join(gateHome(), "update-gate.json");
export const lockFile = () => join(gateHome(), "update-gate.lock");
export const vsixDir = () => join(gateHome(), "vsix");

/** One check of one Claude Code version with one patcher (`fingerprint`). */
export interface CheckRecord {
  version: string;
  fingerprint: string;
  ok: boolean;
  failed: string[];
  warnings: string[];
  at: string;
  /** Checked with the phone remote (the feature set is part of the check's key). */
  remote?: boolean;
  /** sha256 of the patched files the check produced, to compare an installed copy with. */
  outputs?: Record<string, string>;
  /** Failed only on a smoke run whose repeat couldn't run: not kept, the next run checks again. */
  retry?: boolean;
}

export interface EditorState {
  /**
   * The newest version that passed and was installed: its folder and its `extensions.json` entry,
   * for a rollback in place (`reinstate`); without them, or with the folder gone, from its VSIX.
   */
  good?: { version: string; dir?: string; entry?: unknown };
  /** A newer version that failed its check with the patcher `fingerprint`. */
  held?: { version: string; failed: string[]; fingerprint: string; at: string; retry?: boolean };
  /** Checks done, keyed `version@fingerprint`. */
  checks?: Record<string, CheckRecord>;
  /** Whether the installed copy has the phone remote (`cce-remote/`), last seen. */
  remote?: boolean;
  /**
   * The folder the gate pinned: its own pin, a VSIX it installed, a rollback. A pin on another
   * folder with a version older than the good one is someone else's (Install Specific Version…):
   * that version stays, patched, and isn't updated (`pinOf`). `uninstall-agent` takes off the
   * gate's pin only.
   */
  pinnedDir?: string;
}

export interface GateState {
  editors: Record<string, EditorState>;
  /** Notifications sent, keyed by event, with when. */
  notified: Record<string, string>;
  lastRun?: { at: string; summary: string };
  /** Since when the patcher has had uncommitted changes, which keep the gate waiting. */
  pausedSince?: string;
  /** Since when every run has ended in an error (cleared by a run without one). */
  failingSince?: string;
}

export function emptyState(): GateState {
  return { editors: {}, notified: {} };
}

export function loadState(): GateState {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.editors !== "object" || raw.editors === null || Array.isArray(raw.editors)) return emptyState();
    return { ...raw, editors: raw.editors, notified: raw.notified && typeof raw.notified === "object" ? raw.notified : {} };
  } catch {
    return emptyState();
  }
}

/** Written to a temporary file and renamed, so a crash never leaves half a state file. */
export function saveState(state: GateState): void {
  mkdirSync(gateHome(), { recursive: true });
  const tmp = `${stateFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, stateFile());
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A run ends within half an hour (update.ts's watchdog): a lock this old is left over, whatever its pid. */
const LOCK_STALE_MS = 2 * 3600_000;

/**
 * Takes the gate's lock and returns its release, or undefined while another living process holds
 * it. A lock left by a process that died is taken over, and so is one older than any run: its pid
 * may live on in another program (pids are reused). (`pid` is for tests.)
 */
export function acquireLock(opts: { pid?: number } = {}): (() => void) | undefined {
  const pid = opts.pid ?? process.pid;
  mkdirSync(gateHome(), { recursive: true });
  const file = lockFile();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(pid));
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(file, "utf8").trim() === String(pid)) rmSync(file, { force: true });
        } catch {}
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder = 0;
      let age = 0;
      try {
        holder = Number(readFileSync(file, "utf8").trim());
        age = Date.now() - statSync(file).mtimeMs;
      } catch {}
      if (Number.isInteger(holder) && holder > 0 && alive(holder) && age < LOCK_STALE_MS) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

/** Keeps the VSIXs of the `keep` versions and the `newest` newest ones; removes the rest and broken-off downloads. */
export function pruneVsix(keep: string[], newest: number): void {
  const dir = vsixDir();
  if (!existsSync(dir)) return;
  const files = readdirSync(dir);
  for (const f of files) if (f.endsWith(".part")) rmSync(join(dir, f), { force: true });
  const vsixes = files.filter((f) => f.endsWith(".vsix")).sort((a, b) => compareVersions(b, a));
  vsixes.forEach((f, i) => {
    const version = f.match(/(\d+\.\d+\.\d+)/)?.[1] ?? "";
    if (i >= newest && !keep.includes(version)) rmSync(join(dir, f), { force: true });
  });
}
