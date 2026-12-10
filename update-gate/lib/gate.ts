/**
 * One pass of the update gate, per gated editor (design: docs/superpowers/specs/2026-12-10-update-gate-design.md):
 *
 * 1. The installed Claude Code stays patched with the current patcher. A version that came in
 *    without the gate is checked and patched; if it fails, the last good version goes back in.
 * 2. A newer Marketplace version is installed only once it passed the check; else it is held
 *    until the patcher changes or a newer version comes.
 *
 * Every side effect comes in through `GateDeps`, so the tests can play every case.
 */
import { compareVersions, type PatchReport } from "../../patch.ts";
import type { CheckResult, Source } from "./check.ts";
import type { GatedEditor, Installed } from "./editors.ts";
import type { MarketVersion } from "./marketplace.ts";
import type { CheckRecord, EditorState, GateState } from "./state.ts";
import { featureNames } from "./system.ts";

export interface GateDeps {
  editors(): GatedEditor[];
  installed(e: GatedEditor): Installed | undefined;
  /** Whether the folder is complete (VS Code may still be extracting it); waits a while first. */
  waitComplete(dir: string): Promise<boolean>;
  /** Whether a folder is on disk with what the patch needs, right now. */
  present(dir: string): boolean;
  latest(e: GatedEditor): Promise<MarketVersion | undefined>;
  /** The VSIX of `version` for this Mac (cached). */
  download(version: string): Promise<string>;
  check(src: Source, remote: boolean): Promise<CheckResult>;
  /** Installs the VSIX with the editor's CLI, which pins it. */
  install(e: GatedEditor, vsix: string): void;
  /** Pins the installed copy in place (its folder untouched); true when it changed something. */
  pin(e: GatedEditor, dir: string): boolean;
  /** Makes the folder the installed one again, its saved entry back in extensions.json, pinned; false when it can't. */
  reinstate(e: GatedEditor, dir: string, entry: unknown): boolean;
  apply(dir: string, remote: boolean): PatchReport;
  hashes(dir: string): Record<string, string>;
  markObsolete(extDir: string, keepDir: string): void;
  /** Takes the folder off `.obsolete` (VS Code would delete it at its next start); true when it was on. */
  unobsolete(extDir: string, dir: string): boolean;
  /**
   * Writes the state now: before a pin, after an install and after each editor, so a run that
   * stops part-way (a crash, logout, the watchdog) doesn't forget whose pin it is.
   */
  save(): void;
  notify(subtitle: string, message: string): void;
  log(line: string): void;
  /** The patcher's commit (or content hash): a check holds for one version and one fingerprint. */
  fingerprint: string;
  now(): Date;
}

const MAX_CHECKS = 20;
const MAX_NOTIFIED = 100;
const FAILING_NOTICE_AFTER = 24 * 3600_000;

function sameOutputs(a: Record<string, string>, b: Record<string, string> | undefined): boolean {
  if (!b) return false;
  const keys = Object.keys(b);
  return keys.length > 0 && keys.length === Object.keys(a).length && keys.every((k) => a[k] === b[k]);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What `good` keeps of an installed copy: enough to put it back in place. */
const goodOf = (inst: Installed): NonNullable<EditorState["good"]> => ({ version: inst.version, dir: inst.dir, entry: inst.entry });

/**
 * Who pinned the installed copy. A pin on a folder the gate didn't pin, on a version older than
 * the good one, is someone else's (Install Specific Version…): that version stays. A pin on the
 * good version or a newer one is the gate's: VS Code's Update button and the CLI carry the gate's
 * pin over to the version they install (`pinned` stays as it was), and a run that stopped right
 * after installing a VSIX didn't get to write down its folder. Before there is a good version,
 * every pin is someone else's.
 */
export function pinOf(inst: Installed, st: EditorState): "none" | "gate" | "outside" {
  if (!inst.pinned) return "none";
  if (inst.dir === st.pinnedDir || (!!st.good && compareVersions(inst.version, st.good.version) >= 0)) return "gate";
  return "outside";
}

class Pass {
  /** What went wrong in this run, for the notice after a day of failing runs. */
  readonly errors: string[] = [];

  constructor(
    readonly deps: GateDeps,
    readonly state: GateState,
  ) {}

  get at(): string {
    return this.deps.now().toISOString();
  }

  /** Each event is announced once. */
  notifyOnce(key: string, subtitle: string, text: string): void {
    if (this.state.notified[key]) return;
    this.deps.notify(subtitle, text);
    this.deps.log(`notified: ${subtitle}: ${text}`);
    this.state.notified[key] = this.at;
    const keys = Object.keys(this.state.notified);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_NOTIFIED))) delete this.state.notified[old];
  }

  /** A check holds for one version, one patcher and one feature set. */
  key(version: string, remote: boolean): string {
    return `${version}@${this.deps.fingerprint}${remote ? "" : "+no-remote"}`;
  }

  async check(st: EditorState, src: Source, remote: boolean): Promise<CheckRecord> {
    const r = await this.deps.check(src, remote);
    const rec: CheckRecord = { version: r.version, fingerprint: this.deps.fingerprint, remote, ok: r.ok, failed: r.failed, warnings: r.warnings, at: this.at, outputs: r.outputs };
    if (r.retry) rec.retry = true;
    st.checks ??= {};
    // A failure the smoke test couldn't confirm isn't kept: the next run checks again.
    if (!r.retry) st.checks[this.key(r.version, remote)] = rec;
    const keys = Object.keys(st.checks);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_CHECKS))) delete st.checks[old];
    this.deps.log(`check ${r.version}: ${r.ok ? "passed" : `FAILED ${r.failed.join(", ")}`}${r.warnings.length ? ` (warnings: ${r.warnings.join("; ")})` : ""}`);
    return rec;
  }

  /** Whether `dir` is still the installed folder: VS Code may change it during a check that takes a while. */
  still(e: GatedEditor, dir: string): boolean {
    return this.deps.installed(e)?.dir === dir;
  }

  /** Installs `version` from its VSIX and patches it; ok when the patched files are the checked ones. */
  installAndPatch(e: GatedEditor, vsix: string, version: string, remote: boolean, outputs: Record<string, string> | undefined): { ok: boolean; inst: Installed } {
    this.deps.install(e, vsix);
    const now = this.deps.installed(e);
    if (!now || now.version !== version) throw new Error(`after installing ${version}, ${e.label} has ${now?.version ?? "no Claude Code"}`);
    const report = this.deps.apply(now.dir, remote);
    const ok = report.failed.length === 0 && sameOutputs(this.deps.hashes(now.dir), outputs);
    if (ok) this.deps.markObsolete(e.extDir, now.dir);
    return { ok, inst: this.deps.installed(e) ?? now };
  }

  mismatch(version: string): void {
    this.notifyOnce(
      `mismatch:${version}@${this.deps.fingerprint}`,
      `Claude Code ${version}: Patch weicht ab`,
      "Installiert, aber die gepatchten Dateien sind nicht die geprüften. Bitte `bun run update-gate/update.ts status` ansehen.",
    );
  }

  /**
   * A version from outside the gate that fails goes back to the good one, once that passes with
   * the current patcher. In place while its folder is still there: VS Code deletes a folder it
   * replaced only at its next start, and windows that haven't reloaded still run the good version
   * from it, so nothing is extracted or deleted under them. Else from its VSIX. Undefined when the
   * good version fails too, or Claude Code changed meanwhile (the next run looks again).
   */
  async rollback(e: GatedEditor, st: EditorState, inst: Installed, rec: CheckRecord, good: NonNullable<EditorState["good"]>, remote: boolean): Promise<string | undefined> {
    const key = this.key(good.version, remote);
    let back: Installed;
    if (good.dir && good.entry && this.deps.present(good.dir)) {
      const goodRec = st.checks?.[key] ?? (await this.check(st, { dir: good.dir }, remote));
      if (!goodRec.ok || !this.still(e, inst.dir)) return undefined;
      if (!this.deps.reinstate(e, good.dir, good.entry)) throw new Error(`could not put ${good.version} back into ${e.label}'s extensions.json`);
      const now = this.deps.installed(e);
      if (!now || now.dir !== good.dir) throw new Error(`after putting ${good.version} back, ${e.label} has ${now?.version ?? "no Claude Code"}`);
      if (!sameOutputs(this.deps.hashes(now.dir), goodRec.outputs)) {
        const report = this.deps.apply(now.dir, remote);
        if (report.failed.length > 0 || !sameOutputs(this.deps.hashes(now.dir), goodRec.outputs)) this.mismatch(good.version);
      }
      back = this.deps.installed(e) ?? now;
    } else {
      const vsix = await this.deps.download(good.version);
      const goodRec = st.checks?.[key] ?? (await this.check(st, { vsix }, remote));
      if (!goodRec.ok || !this.still(e, inst.dir)) return undefined;
      const done = this.installAndPatch(e, vsix, good.version, remote, goodRec.outputs);
      if (!done.ok) this.mismatch(good.version);
      back = done.inst;
    }
    const fp = this.deps.fingerprint;
    const missing = featureNames(rec.failed);
    st.good = goodOf(back);
    st.pinnedDir = back.dir;
    st.held = { version: inst.version, failed: rec.failed, fingerprint: fp, at: this.at, ...(rec.retry ? { retry: true } : {}) };
    this.deps.save();
    // Said again the next day: VS Code putting the same version in again is news.
    this.notifyOnce(
      `rollback:${inst.version}@${fp}:${this.at.slice(0, 10)}`,
      `Claude Code ${inst.version} zurückgerollt`,
      `Kam ohne die Update-Schleuse und passt nicht zum Patch (${missing}). Zurück auf ${good.version}: Fenster neu laden.`,
    );
    return `${inst.version} failed (${missing}), rolled back to ${good.version}`;
  }

  /** Step 1: the installed version, patched with the current patcher. `ownPin`: false for a pin someone else set. */
  async keepPatched(e: GatedEditor, st: EditorState, inst: Installed, remote: boolean, ownPin: boolean): Promise<string> {
    const key = this.key(inst.version, remote);
    const rec = st.checks?.[key] ?? (await this.check(st, { dir: inst.dir }, remote));

    if (rec.ok) {
      let done = "";
      if (!sameOutputs(this.deps.hashes(inst.dir), rec.outputs)) {
        const report = this.deps.apply(inst.dir, remote);
        if (report.failed.length > 0 || !sameOutputs(this.deps.hashes(inst.dir), rec.outputs)) {
          this.mismatch(inst.version);
          return `${inst.version} patched, but differs from the check`;
        }
        if (inst.patched) this.notifyOnce(`updated:${key}`, `Patch für Claude Code ${inst.version} aktualisiert`, "Fenster neu laden, um ihn zu nutzen.");
        else this.notifyOnce(`patched:${key}`, `Claude Code ${inst.version} ist jetzt gepatcht`, "Kam ohne die Update-Schleuse, hat die Prüfung bestanden. Fenster neu laden.");
        done = inst.patched ? `${inst.version} patch updated` : `${inst.version} patched`;
      }
      // Good only once its patch is the checked one, and only on the gate's own pin: a version
      // someone else chose would lower the bar for whose pin is whose (`pinOf`).
      if (ownPin) st.good = goodOf(inst);
      return done;
    }

    const missing = featureNames(rec.failed);
    const good = st.good;
    let why = "";
    if (ownPin && good && compareVersions(good.version, inst.version) !== 0) {
      try {
        const back = await this.rollback(e, st, inst, rec, good, remote);
        if (back) return back;
        if (!this.still(e, inst.dir)) return `Claude Code changed during the check of ${good.version}: next run`;
      } catch (err) {
        this.deps.log(`${e.label}: going back to ${good.version} failed: ${message(err)}`);
        this.errors.push(`${e.label}: going back to ${good.version}: ${message(err)}`);
        why = ` Zurück auf ${good.version} ging nicht (${message(err)}).`;
      }
    }

    if (inst.patched) {
      // This patcher's own partial patch: said when it was made.
      if (sameOutputs(this.deps.hashes(inst.dir), rec.outputs)) return `${inst.version} patched in part (${missing} missing)`;
      this.notifyOnce(`regressed:${key}`, "Patcher-Stand besteht die Prüfung nicht", `Für Claude Code ${inst.version} fehlt: ${missing}. Der installierte Patch bleibt, wie er ist.${why}`);
      return `current patcher fails on ${inst.version} (${missing}), installed patch kept`;
    }

    // Nothing to go back to: a partial patch is still better than none.
    try {
      this.deps.apply(inst.dir, remote);
    } catch (err) {
      this.deps.log(`${e.label}: patching ${inst.version} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      this.errors.push(`${e.label}: patching ${inst.version}: ${message(err)}`);
      this.notifyOnce(`broke:${key}`, `Claude Code ${inst.version} nicht gepatcht`, `Der Patcher bricht ab (${message(err)}).${why} Der Patch muss angepasst werden.`);
      return `${inst.version} not patched (the patcher broke: ${message(err)})`;
    }
    this.notifyOnce(`partial:${key}`, `Claude Code ${inst.version} nur teilweise gepatcht`, `Es fehlt: ${missing}.${why} Fenster neu laden; der Patch muss angepasst werden.`);
    return `${inst.version} patched in part (${missing} missing)`;
  }

  /** Step 2: the newest Marketplace version, once it passed. */
  async upgrade(e: GatedEditor, st: EditorState, remote: boolean): Promise<string> {
    const fp = this.deps.fingerprint;
    let latest: MarketVersion | undefined;
    try {
      latest = await this.deps.latest(e);
    } catch (err) {
      this.deps.log(`${e.label}: Marketplace: ${message(err)}`);
      this.errors.push(`${e.label}: Marketplace: ${message(err)}`);
      return "Marketplace unreachable";
    }
    const current = this.deps.installed(e);
    if (!current) return "";
    if (!latest || compareVersions(latest.version, current.version) <= 0) {
      if (st.held && compareVersions(st.held.version, current.version) <= 0) delete st.held;
      return `${current.version} up to date`;
    }
    if (st.held?.version === latest.version && st.held.fingerprint === fp && !st.held.retry) return `${latest.version} held (${featureNames(st.held.failed)}), on ${current.version}`;

    const vsix = await this.deps.download(latest.version);
    const rec = st.checks?.[this.key(latest.version, remote)] ?? (await this.check(st, { vsix }, remote));
    if (!rec.ok) {
      st.held = { version: latest.version, failed: rec.failed, fingerprint: fp, at: this.at, ...(rec.retry ? { retry: true } : {}) };
      this.notifyOnce(
        `held:${latest.version}:${rec.failed.join("|")}`,
        `Claude Code ${latest.version} zurückgehalten`,
        `Der Patch passt noch nicht: ${featureNames(rec.failed)}. Du bleibst auf ${current.version}.`,
      );
      return `${latest.version} held (${featureNames(rec.failed)}), on ${current.version}`;
    }
    if (!this.still(e, current.dir)) return `Claude Code changed during the check of ${latest.version}: next run`;
    const done = this.installAndPatch(e, vsix, latest.version, remote, rec.outputs);
    st.pinnedDir = done.inst.dir;
    if (!done.ok) {
      this.deps.save();
      this.mismatch(latest.version);
      return `${latest.version} installed, but its patch differs from the check`;
    }
    st.good = goodOf(done.inst);
    delete st.held;
    this.deps.save();
    this.notifyOnce(`ready:${latest.version}`, `Claude Code ${latest.version} ist bereit`, "Gepatcht und geprüft. Fenster neu laden (Developer: Reload Window).");
    return `${latest.version} installed`;
  }

  async editor(e: GatedEditor): Promise<string> {
    const st = (this.state.editors[e.label] ??= {});
    const first = this.deps.installed(e);
    if (!first) return "Claude Code not installed";
    if (!(await this.deps.waitComplete(first.dir))) return `${first.dir} incomplete (VS Code is still writing it), next run`;
    const inst = this.deps.installed(e) ?? first;
    // A patched copy keeps its feature set (`--no-remote`); an unpatched one gets the last one seen.
    const remote = inst.patched ? inst.remote : (st.remote ?? true);
    st.remote = remote;
    const ownPin = pinOf(inst, st) !== "outside";
    const kept = await this.keepPatched(e, st, inst, remote, ownPin);
    const now = this.deps.installed(e);
    // An installed folder must never be on `.obsolete`: VS Code would drop it at its next start.
    if (now && this.deps.unobsolete(e.extDir, now.dir)) this.deps.log(`${e.label}: took ${now.dir} off .obsolete`);
    if (!ownPin) return [kept, `${inst.version} pinned outside the gate: not updated`].filter(Boolean).join("; ");
    // VS Code changed Claude Code during this run (not the gate's rollback): the next run looks at it.
    if (now && now.dir !== inst.dir && now.dir !== st.pinnedDir) return [kept, "Claude Code changed during this run: next run"].filter(Boolean).join("; ");
    // Whatever stays installed is pinned: from now on only the gate updates Claude Code.
    let pinned = "";
    if (now && !now.pinned) {
      // Written down first: a run that stops right after the pin still knows it as its own.
      const before = st.pinnedDir;
      st.pinnedDir = now.dir;
      this.deps.save();
      if (this.deps.pin(e, now.dir)) {
        this.deps.log(`${e.label}: pinned Claude Code ${now.version}`);
        pinned = `${now.version} pinned`;
      } else {
        st.pinnedDir = before;
      }
    } else if (now?.pinned && now.dir === inst.dir && st.pinnedDir !== now.dir) {
      // The pin VS Code carried over, on a version that stays: the gate's from now on.
      st.pinnedDir = now.dir;
      this.deps.save();
      this.deps.log(`${e.label}: Claude Code ${now.version} came pinned, kept as the gate's pin`);
    }
    const upgraded = await this.upgrade(e, st, remote);
    return [kept, pinned, upgraded].filter(Boolean).join("; ");
  }
}

/** One pass over every gated editor; returns a one-line summary (also kept in `state.lastRun`). */
export async function runGate(deps: GateDeps, state: GateState): Promise<string> {
  delete state.pausedSince;
  const pass = new Pass(deps, state);
  const lines: string[] = [];
  for (const e of deps.editors()) {
    try {
      lines.push(`${e.label}: ${await pass.editor(e)}`);
    } catch (err) {
      deps.log(`${e.label}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      pass.errors.push(`${e.label}: ${message(err)}`);
      lines.push(`${e.label}: error: ${message(err)}`);
    }
    deps.save();
  }
  // A run can fail for an hour (no network); a day of nothing but failing runs is said once.
  if (pass.errors.length > 0) {
    state.failingSince ??= pass.at;
    if (Date.parse(pass.at) - Date.parse(state.failingSince) >= FAILING_NOTICE_AFTER) {
      pass.notifyOnce(
        `failing:${state.failingSince}`,
        "Update-Schleuse läuft nicht sauber",
        `Seit über einem Tag endet jeder Lauf mit einem Fehler, zuletzt: ${pass.errors[0]}. Neue Claude-Code-Versionen kommen so nicht an.`,
      );
    }
  } else {
    delete state.failingSince;
  }
  const summary = lines.join("; ") || "no gated editor with Claude Code";
  state.lastRun = { at: pass.at, summary };
  return summary;
}

const PAUSE_NOTICE_AFTER = 24 * 3600_000;

/**
 * The patcher isn't released (uncommitted changes, a checkout that isn't main, a rebase or merge
 * going on, or git can't tell), so the gate does nothing: it never patches with a half-done
 * patcher. While someone works on it that's right; left for a day, new versions would wait
 * unseen, so it is said once. A Claude Code that runs unpatched meanwhile (`unpatched`: VS Code
 * put it in) is said at once, once per version.
 */
export function pauseForEdits(
  state: GateState,
  patcher: { dirty: string[]; error?: string; blocked?: string },
  now: Date,
  notify: (subtitle: string, message: string) => void,
  unpatched: { label: string; version: string }[] = [],
): void {
  const waiting = patcher.error ? "der Patcher lässt sich nicht prüfen" : patcher.blocked ? `Patcher-Stand nicht freigegeben: ${patcher.blocked}` : "nicht committete Änderungen am Patcher";
  for (const u of unpatched) {
    const key = `paused-unpatched:${u.label}:${u.version}`;
    if (state.notified[key]) continue;
    notify(`Claude Code ${u.version} ist nicht gepatcht`, `${u.label}: Die Update-Schleuse wartet (${waiting}) und patcht bis dahin nichts.`);
    state.notified[key] = now.toISOString();
  }
  state.pausedSince ??= now.toISOString();
  const key = `paused:${state.pausedSince}`;
  if (now.getTime() - Date.parse(state.pausedSince) < PAUSE_NOTICE_AFTER || state.notified[key]) return;
  const files = `${patcher.dirty.slice(0, 3).join(", ")}${patcher.dirty.length > 3 ? " …" : ""}`;
  notify(
    "Update-Schleuse pausiert",
    patcher.error
      ? `Der Patcher lässt sich nicht prüfen (${patcher.error}). Neue Claude-Code-Versionen warten, bis das behoben ist.`
      : patcher.blocked
        ? `Der Patcher-Stand ist gerade nicht freigegeben (${patcher.blocked}). Neue Claude-Code-Versionen warten, bis main wieder ausgecheckt ist und nichts mehr in Arbeit ist.`
        : `Der Patcher hat nicht committete Änderungen (${files}). Neue Claude-Code-Versionen warten, bis sie committet sind.`,
  );
  state.notified[key] = now.toISOString();
}
