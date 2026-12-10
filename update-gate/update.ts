#!/usr/bin/env bun
/**
 * The update gate (design: docs/superpowers/specs/2026-12-10-update-gate-design.md): Claude Code in
 * VS Code Insiders and VS Code stays pinned, and a new version goes in only once the patch passed
 * on it in a sandbox. A version the patch doesn't fit yet is held back, with a notification.
 *
 * Usage: bun run update-gate/update.ts <command>
 *   run                  one pass (the LaunchAgent runs it hourly, at login, when extensions change
 *                        and after a commit in this repo)
 *   status               what's installed, held back, and how the last run went
 *   check [version]      checks a Marketplace version (default: the newest) without installing it
 *   check --dir <path>   checks a Claude Code folder (its originals: the .bak files where patched)
 *         --no-remote    either check without the phone remote
 *   install-agent        one pass (which pins Claude Code where it is), then starts the LaunchAgent
 *   uninstall-agent      stops and removes the LaunchAgent and takes off the gate's pin
 */
import { renameSync, statSync } from "fs";
import { basename, join, resolve } from "path";
import { compareVersions, patchOne } from "../patch.ts";
import { AGENT_LABEL, agentInstalled, agentLoaded, agentWatchPaths, gateLogFile, installAgent, uninstallAgent } from "./lib/agent.ts";
import { checkSource, isComplete, outputHashes, type Source } from "./lib/check.ts";
import { gatedEditors, installed, installVsix, markObsolete, pinInstalled, reinstate, unobsolete, waitComplete, type GatedEditor } from "./lib/editors.ts";
import { pauseForEdits, pinOf, runGate, type GateDeps } from "./lib/gate.ts";
import { downloadVsix, latestVersion } from "./lib/marketplace.ts";
import { releasePins } from "./lib/release.ts";
import { smokeTest } from "./lib/smoke.ts";
import { acquireLock, loadState, pruneVsix, saveState, stateFile, vsixDir, type GateState } from "./lib/state.ts";
import { featureNames, notify, patcherStatus } from "./lib/system.ts";

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "update-gate", "update.ts");
const PLATFORM = `darwin-${process.arch === "arm64" ? "arm64" : "x64"}`;
const LOG_MAX = 5 * 1024 * 1024;
/** launchd starts no run while one is going: a run that hangs ends itself (downloads, installs and checks have their own limits). */
const WATCHDOG_MS = 45 * 60_000;

const USAGE = `Usage: bun run update-gate/update.ts <command>
  run                  one pass: keep Claude Code patched, install a newer version once it passes
  status               what's installed, held back, and how the last run went
  check [version]      check a Marketplace version (default: the newest) without installing it
  check --dir <path>   check a Claude Code folder
        --no-remote    either check without the phone remote
  install-agent        one pass (it pins Claude Code where it is), then start the LaunchAgent
  uninstall-agent      stop and remove the LaunchAgent, and take off the gate's pin`;

/** Why the gate waits, for a person. */
const waitingFor = (p: { dirty: string[]; error?: string; blocked?: string }) =>
  p.error ?? (p.blocked ? `the patcher isn't released: ${p.blocked}` : `the patcher has uncommitted changes (${p.dirty.join(", ")})`);

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Under launchd, stdout is the log file; in a terminal, the terminal. */
function log(line: string): void {
  console.log(`${stamp()} ${line}`);
}

/** Keeps one old log. Under launchd the rest of this run still goes to it; the next run starts a new one. */
function rotateLog(): void {
  const file = gateLogFile();
  try {
    if (statSync(file).size > LOG_MAX) renameSync(file, `${file}.1`);
  } catch {}
}

function deps(fingerprint: string, editors: GatedEditor[], save: () => void): GateDeps {
  return {
    editors: () => editors,
    installed,
    waitComplete: (dir) => waitComplete(dir),
    present: isComplete,
    // An editor whose version isn't known gets every version: VS Code checks the engine again.
    latest: (e) => latestVersion(PLATFORM, e.appVersion ?? ""),
    download: (version) => downloadVsix(version, PLATFORM, vsixDir()),
    check: (src, remote) => checkSource(src, remote, smokeTest),
    install: (e, vsix) => installVsix(e, vsix),
    pin: pinInstalled,
    reinstate,
    apply: (dir, remote) => patchOne(dir, `Claude Code (${basename(dir)})`, false, remote),
    hashes: outputHashes,
    markObsolete,
    unobsolete,
    save,
    notify,
    log,
    fingerprint,
    now: () => new Date(),
  };
}

/** The VSIXs a rollback or a held version may still need. */
function keptVersions(state: GateState): string[] {
  return Object.values(state.editors).flatMap((st) => [st.good?.version, st.held?.version]).filter((v): v is string => !!v);
}

/** One gate pass under the lock; its summary, or undefined when another run holds the lock. */
async function pass(): Promise<string | undefined> {
  const release = acquireLock();
  if (!release) return undefined;
  try {
    const state = loadState();
    const patcher = patcherStatus(REPO);
    if (!patcher.clean) {
      const unpatched = gatedEditors().flatMap((e) => {
        const inst = installed(e);
        return inst && !inst.patched ? [{ label: e.label, version: inst.version }] : [];
      });
      pauseForEdits(state, patcher, new Date(), notify, unpatched);
      saveState(state);
      return `waiting: ${waitingFor(patcher)}`;
    }
    const summary = await runGate(deps(patcher.fingerprint, gatedEditors(), () => saveState(state)), state);
    saveState(state);
    pruneVsix(keptVersions(state), 2);
    return summary;
  } finally {
    release();
  }
}

async function run(): Promise<number> {
  rotateLog();
  const watchdog = setTimeout(() => {
    log(`watchdog: the run took over ${WATCHDOG_MS / 60_000} minutes and was ended`);
    process.exit(1);
  }, WATCHDOG_MS);
  watchdog.unref?.();
  try {
    log((await pass()) ?? "another run is still going: skipped");
  } finally {
    clearTimeout(watchdog);
  }
  return 0;
}

function status(): number {
  const state = loadState();
  const patcher = patcherStatus(REPO);
  const agent = agentInstalled() ? (agentLoaded() ? `installed and loaded (${AGENT_LABEL})` : `installed, not loaded (${AGENT_LABEL})`) : "not installed";
  console.log("Update gate");
  console.log(`  LaunchAgent: ${agent}`);
  console.log(`  Patcher: ${patcher.clean ? `released (${patcher.fingerprint.slice(0, 12)})` : `${waitingFor(patcher)}: the gate waits`}`);
  if (state.pausedSince) console.log(`  Waiting since: ${stamp(new Date(state.pausedSince))}`);
  console.log(`  Last run: ${state.lastRun ? `${stamp(new Date(state.lastRun.at))}: ${state.lastRun.summary}` : "never"}`);
  if (state.failingSince) console.log(`  Every run has failed since: ${stamp(new Date(state.failingSince))}`);
  console.log(`  Log: ${gateLogFile()}`);
  console.log(`  State: ${stateFile()}`);

  for (const e of gatedEditors()) {
    const inst = installed(e);
    const st = state.editors[e.label] ?? {};
    console.log(`\n${e.label}${e.appVersion ? ` ${e.appVersion}` : ""}`);
    if (!inst) {
      console.log("  Claude Code: not installed");
      continue;
    }
    const pin = {
      none: "NOT pinned, so VS Code may update it",
      gate: "pinned by the gate",
      outside: "pinned outside the gate (Install Specific Version…): kept patched, not updated",
    }[pinOf(inst, st)];
    const flags = [pin, inst.patched ? "patched" : "NOT patched", inst.remote ? "phone remote" : "no phone remote"];
    console.log(`  Claude Code: ${inst.version} (${flags.join("; ")})`);
    console.log(`    ${inst.dir}`);
    if (st.good) console.log(`  Last good: ${st.good.version}`);
    if (st.held) console.log(`  Held back: ${st.held.version} since ${stamp(new Date(st.held.at))}: ${featureNames(st.held.failed)} (${st.held.failed.join(", ")})`);
    const checks = Object.values(st.checks ?? {}).sort((a, b) => compareVersions(b.version, a.version) || b.at.localeCompare(a.at));
    for (const c of checks.slice(0, 3)) {
      const verdict = c.ok ? "passed" : `FAILED: ${c.failed.join(", ")}`;
      console.log(`  Check ${c.version} (patcher ${c.fingerprint.slice(0, 12)}, ${stamp(new Date(c.at))}): ${verdict}`);
      for (const w of c.warnings) console.log(`    warning: ${w}`);
    }
  }
  return 0;
}

async function check(args: string[]): Promise<number> {
  const remote = !args.includes("--no-remote");
  const rest = args.filter((a) => a !== "--no-remote");
  let src: Source;
  if (rest[0] === "--dir") {
    if (!rest[1]) {
      console.error(USAGE);
      return 1;
    }
    src = { dir: resolve(rest[1]) };
  } else {
    if (rest[0] && !/^\d+\.\d+\.\d+$/.test(rest[0])) {
      console.error(USAGE);
      return 1;
    }
    const version = rest[0] ?? (await latestVersion(PLATFORM, gatedEditors()[0]?.appVersion ?? ""))?.version;
    if (!version) {
      console.error("The Marketplace lists no Claude Code version for this Mac.");
      return 1;
    }
    console.log(`Downloading Claude Code ${version} (${PLATFORM})…`);
    src = { vsix: await downloadVsix(version, PLATFORM, vsixDir()) };
  }
  const r = await checkSource(src, remote, smokeTest);
  console.log(`\nClaude Code ${r.version}${remote ? "" : " (without the phone remote)"}: ${r.ok ? "passes" : `FAILS: ${featureNames(r.failed)}`}`);
  for (const f of r.failed) console.log(`  failed: ${f}`);
  for (const w of r.warnings) console.log(`  warning: ${w}`);
  return r.ok ? 0 : 2;
}

async function installAgentCommand(): Promise<number> {
  const patcher = patcherStatus(REPO);
  if (!patcher.clean) {
    console.error(
      patcher.error
        ? `Can't tell whether the patcher is committed: ${patcher.error}`
        : patcher.blocked
          ? `The patcher isn't released: ${patcher.blocked}.\nCheck out main, with nothing half done: the gate rolls out main only.`
          : `The patcher has uncommitted changes (${patcher.dirty.join(", ")}).\nCommit them first: the gate only patches with a committed patcher.`,
    );
    return 1;
  }
  const editors = gatedEditors();
  if (editors.length === 0) {
    console.error("Neither VS Code Insiders nor VS Code is installed in /Applications or ~/Applications.");
    return 1;
  }
  // A first pass right here, so what it does shows in the terminal; it pins Claude Code in place.
  const summary = await pass();
  if (!summary) {
    console.error("A gate run is going on right now; try again in a minute.");
    return 1;
  }
  console.log(`\n${summary}`);
  installAgent({ bun: process.execPath, script: SCRIPT, repo: REPO, watch: agentWatchPaths(editors.map((e) => e.extDir), REPO), log: gateLogFile() });
  console.log(`\nLaunchAgent ${AGENT_LABEL} started: it runs now, hourly, at login, when extensions change and after commits here.`);
  console.log(`Log: ${gateLogFile()}`);
  console.log("Claude Code is pinned where it is, so open windows keep running. VS Code honors the pin from its next start");
  console.log("for sure; an update it still makes before then is checked by the gate within seconds, and patched or rolled back.");
  // How the gate's notices look; the first one may ask to allow notifications.
  notify("Update-Schleuse ist aktiv", "So sehen ihre Meldungen aus. Neue Claude-Code-Versionen kommen erst nach bestandener Prüfung.");
  console.log('A test notification went out ("Update-Schleuse ist aktiv"). If none showed, allow notifications for');
  console.log("Script Editor in System Settings → Notifications: the gate's notices come from there.");
  return /error/.test(summary) ? 1 : 0;
}

function uninstallAgentCommand(): number {
  console.log(uninstallAgent() ? `LaunchAgent ${AGENT_LABEL} stopped and removed.` : "The LaunchAgent wasn't installed.");
  const released = releasePins();
  console.log(
    released.length > 0
      ? `Pin taken off (${released.join("; ")}): VS Code updates Claude Code by itself again, unpatched until patch.ts runs.`
      : "No pin of the gate's to take off.",
  );
  return 0;
}

async function main(argv: string[]): Promise<number> {
  if (!process.versions.bun) {
    console.error("The update gate runs on Bun: bun run update-gate/update.ts <command>");
    return 1;
  }
  const [command, ...args] = argv;
  switch (command) {
    case "run":
      return run();
    case "status":
      return status();
    case "check":
      return check(args);
    case "install-agent":
      return installAgentCommand();
    case "uninstall-agent":
      return uninstallAgentCommand();
    default:
      console.error(USAGE);
      return 1;
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  main(argv).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      // The log keeps the stack; a person at the terminal gets the reason.
      const detail = err instanceof Error ? (argv[0] === "run" ? (err.stack ?? err.message) : err.message) : String(err);
      if (argv[0] === "run") log(`error: ${detail}`);
      else console.error(`Error: ${detail}`);
      process.exitCode = 1;
    },
  );
}
