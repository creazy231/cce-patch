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
  latest(e: GatedEditor): Promise<MarketVersion | undefined>;
  /** The VSIX of `version` for this Mac (cached). */
  download(version: string): Promise<string>;
  check(src: Source, remote: boolean): Promise<CheckResult>;
  /** Installs the VSIX with the editor's CLI, which pins it. */
  install(e: GatedEditor, vsix: string): void;
  apply(dir: string, remote: boolean): PatchReport;
  hashes(dir: string): Record<string, string>;
  markObsolete(extDir: string, keepDir: string): void;
  notify(subtitle: string, message: string): void;
  log(line: string): void;
  /** The patcher's commit (or content hash): a check holds for one version and one fingerprint. */
  fingerprint: string;
  now(): Date;
}

const MAX_CHECKS = 20;
const MAX_NOTIFIED = 100;

function sameOutputs(a: Record<string, string>, b: Record<string, string> | undefined): boolean {
  if (!b) return false;
  const keys = Object.keys(b);
  return keys.length > 0 && keys.length === Object.keys(a).length && keys.every((k) => a[k] === b[k]);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class Pass {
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

  async check(st: EditorState, src: Source, remote: boolean): Promise<CheckRecord> {
    const r = await this.deps.check(src, remote);
    const rec: CheckRecord = { version: r.version, fingerprint: this.deps.fingerprint, ok: r.ok, failed: r.failed, warnings: r.warnings, at: this.at, outputs: r.outputs };
    st.checks ??= {};
    st.checks[`${r.version}@${this.deps.fingerprint}`] = rec;
    const keys = Object.keys(st.checks);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_CHECKS))) delete st.checks[old];
    this.deps.log(`check ${r.version}: ${r.ok ? "passed" : `FAILED ${r.failed.join(", ")}`}${r.warnings.length ? ` (warnings: ${r.warnings.join("; ")})` : ""}`);
    return rec;
  }

  /** Installs `version` from its VSIX and patches it; ok when the patched files are the checked ones. */
  installAndPatch(e: GatedEditor, vsix: string, version: string, remote: boolean, outputs: Record<string, string> | undefined): { ok: boolean; dir: string } {
    this.deps.install(e, vsix);
    const now = this.deps.installed(e);
    if (!now || now.version !== version) throw new Error(`after installing ${version}, ${e.label} has ${now?.version ?? "no Claude Code"}`);
    const report = this.deps.apply(now.dir, remote);
    const ok = report.failed.length === 0 && sameOutputs(this.deps.hashes(now.dir), outputs);
    if (ok) this.deps.markObsolete(e.extDir, now.dir);
    return { ok, dir: now.dir };
  }

  mismatch(version: string): void {
    this.notifyOnce(
      `mismatch:${version}@${this.deps.fingerprint}`,
      `Claude Code ${version}: Patch weicht ab`,
      "Installiert, aber die gepatchten Dateien sind nicht die geprüften. Bitte `bun run update-gate/update.ts status` ansehen.",
    );
  }

  /** Step 1: the installed version, patched with the current patcher. */
  async keepPatched(e: GatedEditor, st: EditorState, inst: Installed, remote: boolean): Promise<string> {
    const fp = this.deps.fingerprint;
    const key = `${inst.version}@${fp}`;
    const rec = st.checks?.[key] ?? (await this.check(st, { dir: inst.dir }, remote));

    if (rec.ok) {
      st.good = { version: inst.version };
      if (sameOutputs(this.deps.hashes(inst.dir), rec.outputs)) return "";
      const report = this.deps.apply(inst.dir, remote);
      if (report.failed.length > 0 || !sameOutputs(this.deps.hashes(inst.dir), rec.outputs)) {
        this.mismatch(inst.version);
        return `${inst.version} patched, but differs from the check`;
      }
      if (inst.patched) this.notifyOnce(`updated:${key}`, `Patch für Claude Code ${inst.version} aktualisiert`, "Fenster neu laden, um ihn zu nutzen.");
      else this.notifyOnce(`patched:${key}`, `Claude Code ${inst.version} ist jetzt gepatcht`, "Kam ohne die Update-Schleuse, hat die Prüfung bestanden. Fenster neu laden.");
      return inst.patched ? `${inst.version} patch updated` : `${inst.version} patched`;
    }

    const missing = featureNames(rec.failed);
    if (inst.patched) {
      this.notifyOnce(`regressed:${key}`, "Patcher-Stand besteht die Prüfung nicht", `Für Claude Code ${inst.version} fehlt: ${missing}. Der installierte Patch bleibt, wie er ist.`);
      return `current patcher fails on ${inst.version} (${missing}), installed patch kept`;
    }

    // A version from outside the gate that fails: back to the good one, if it still passes.
    const good = st.good;
    if (good && compareVersions(good.version, inst.version) !== 0) {
      const vsix = await this.deps.download(good.version);
      const goodRec = st.checks?.[`${good.version}@${fp}`] ?? (await this.check(st, { vsix }, remote));
      if (goodRec.ok) {
        const back = this.installAndPatch(e, vsix, good.version, remote, goodRec.outputs);
        if (!back.ok) this.mismatch(good.version);
        st.held = { version: inst.version, failed: rec.failed, fingerprint: fp, at: this.at };
        this.notifyOnce(
          `rollback:${inst.version}@${fp}`,
          `Claude Code ${inst.version} zurückgerollt`,
          `Kam ohne die Update-Schleuse und passt nicht zum Patch (${missing}). Zurück auf ${good.version}: Fenster neu laden.`,
        );
        return `${inst.version} failed (${missing}), rolled back to ${good.version}`;
      }
    }

    // Nothing to go back to: a partial patch is still better than none.
    this.deps.apply(inst.dir, remote);
    this.notifyOnce(`partial:${key}`, `Claude Code ${inst.version} nur teilweise gepatcht`, `Es fehlt: ${missing}. Fenster neu laden; der Patch muss angepasst werden.`);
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
      return "Marketplace unreachable";
    }
    const current = this.deps.installed(e);
    if (!current) return "";
    if (!latest || compareVersions(latest.version, current.version) <= 0) {
      if (st.held && compareVersions(st.held.version, current.version) <= 0) delete st.held;
      return `${current.version} up to date`;
    }
    if (st.held?.version === latest.version && st.held.fingerprint === fp) return `${latest.version} held (${featureNames(st.held.failed)}), on ${current.version}`;

    const vsix = await this.deps.download(latest.version);
    const rec = await this.check(st, { vsix }, remote);
    if (!rec.ok) {
      st.held = { version: latest.version, failed: rec.failed, fingerprint: fp, at: this.at };
      this.notifyOnce(
        `held:${latest.version}:${rec.failed.join("|")}`,
        `Claude Code ${latest.version} zurückgehalten`,
        `Der Patch passt noch nicht: ${featureNames(rec.failed)}. Du bleibst auf ${current.version}.`,
      );
      return `${latest.version} held (${featureNames(rec.failed)}), on ${current.version}`;
    }
    const done = this.installAndPatch(e, vsix, latest.version, remote, rec.outputs);
    if (!done.ok) {
      this.mismatch(latest.version);
      return `${latest.version} installed, but its patch differs from the check`;
    }
    st.good = { version: latest.version };
    delete st.held;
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
    const kept = await this.keepPatched(e, st, inst, remote);
    const upgraded = await this.upgrade(e, st, remote);
    return [kept, upgraded].filter(Boolean).join("; ");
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
      lines.push(`${e.label}: error: ${message(err)}`);
    }
  }
  const summary = lines.join("; ") || "no gated editor with Claude Code";
  state.lastRun = { at: pass.at, summary };
  return summary;
}

const PAUSE_NOTICE_AFTER = 24 * 3600_000;

/**
 * The patcher has uncommitted changes, so the gate does nothing: it never patches with a
 * half-edited patcher. While someone works on it that's right; left for a day, new versions
 * would wait unseen, so it is said once.
 */
export function pauseForEdits(state: GateState, dirty: string[], now: Date, notify: (subtitle: string, message: string) => void): void {
  state.pausedSince ??= now.toISOString();
  const key = `paused:${state.pausedSince}`;
  if (now.getTime() - Date.parse(state.pausedSince) < PAUSE_NOTICE_AFTER || state.notified[key]) return;
  const files = `${dirty.slice(0, 3).join(", ")}${dirty.length > 3 ? " …" : ""}`;
  notify("Update-Schleuse pausiert", `Der Patcher hat nicht committete Änderungen (${files}). Neue Claude-Code-Versionen warten, bis sie committet sind.`);
  state.notified[key] = now.toISOString();
}

/**
 * Pins the installed version: reinstalls it from its own Marketplace VSIX with the editor's CLI
 * (which marks it pinned, so VS Code stops updating it) and patches it again.
 */
export async function pinEditor(deps: GateDeps, state: GateState, e: GatedEditor): Promise<string> {
  const pass = new Pass(deps, state);
  const st = (state.editors[e.label] ??= {});
  const inst = deps.installed(e);
  if (!inst) return `${e.label}: Claude Code not installed`;
  if (inst.pinned) return `${e.label}: Claude Code ${inst.version} already pinned`;
  const remote = inst.patched ? inst.remote : (st.remote ?? true);
  st.remote = remote;
  const vsix = await deps.download(inst.version);
  const rec = await pass.check(st, { vsix }, remote);
  const done = pass.installAndPatch(e, vsix, inst.version, remote, rec.outputs);
  if (rec.ok && done.ok) st.good = { version: inst.version };
  return (
    `${e.label}: Claude Code ${inst.version} pinned` +
    (rec.ok ? "" : ` (the patch fails on it: ${featureNames(rec.failed)})`) +
    (rec.ok && !done.ok ? ", but its patched files differ from the check" : "")
  );
}
