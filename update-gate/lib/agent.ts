/**
 * The LaunchAgent that runs the gate: at login, hourly, and whenever a gated editor's extensions
 * change (VS Code installing a version by itself is noticed within seconds).
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

export const AGENT_LABEL = "local.cce-patch.update-gate";
const LAUNCHCTL = "/bin/launchctl";

export const agentPlistPath = (home = homedir()) => join(home, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`);
export const gateLogFile = (home = homedir()) => join(home, "Library", "Logs", "cce-patch", "update-gate.log");

export interface AgentOptions {
  /** Absolute path of bun: launchd's PATH doesn't have it. */
  bun: string;
  script: string;
  repo: string;
  watch: string[];
  log: string;
}

/**
 * What starts a run besides the clock: an editor installing or removing an extension (its folder
 * and `extensions.json`), and a commit in the patcher's repo, which may let a held version in.
 */
export function agentWatchPaths(extDirs: string[], repo: string): string[] {
  const paths = extDirs.flatMap((d) => [d, join(d, "extensions.json")]);
  const commits = join(repo, ".git", "logs", "HEAD");
  if (existsSync(commits)) paths.push(commits);
  return paths;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const strings = (items: string[], indent: string) => items.map((s) => `${indent}<string>${xml(s)}</string>`).join("\n");

export function agentPlist(o: AgentOptions): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings([o.bun, o.script, "run"], "    ")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(o.repo)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>3600</integer>
  <key>WatchPaths</key>
  <array>
${strings(o.watch, "    ")}
  </array>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(o.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(o.log)}</string>
</dict>
</plist>
`;
}

export type Launchctl = (args: string[]) => { status: number; output: string };

const launchctl: Launchctl = (args) => {
  const r = spawnSync(LAUNCHCTL, args, { encoding: "utf8", timeout: 30_000 });
  return { status: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

const domain = () => `gui/${process.getuid!()}`;

export const agentInstalled = (home = homedir()) => existsSync(agentPlistPath(home));

/** Whether launchd has the agent loaded right now. */
export function agentLoaded(run: Launchctl = launchctl): boolean {
  return run(["print", `${domain()}/${AGENT_LABEL}`]).status === 0;
}

/**
 * Writes the plist and (re)loads the agent; RunAtLoad starts a first run at once. A bootstrap right
 * after a bootout can fail while launchd is still taking the old job down ("Input/output error"),
 * so it is tried three times, a second apart.
 */
export function installAgent(o: AgentOptions, run: Launchctl = launchctl, home = homedir(), sleep: (ms: number) => void = Bun.sleepSync): void {
  const plist = agentPlistPath(home);
  mkdirSync(dirname(plist), { recursive: true });
  mkdirSync(dirname(o.log), { recursive: true });
  writeFileSync(plist, agentPlist(o));
  run(["bootout", `${domain()}/${AGENT_LABEL}`]); // not loaded yet: fine
  for (let attempt = 1; ; attempt++) {
    const r = run(["bootstrap", domain(), plist]);
    if (r.status === 0) return;
    if (attempt === 3) throw new Error(`launchctl bootstrap failed (${r.status}): ${r.output}`);
    sleep(1000);
  }
}

/** Unloads the agent and removes its plist; false when there was none. */
export function uninstallAgent(run: Launchctl = launchctl, home = homedir()): boolean {
  const plist = agentPlistPath(home);
  if (!existsSync(plist)) return false;
  run(["bootout", `${domain()}/${AGENT_LABEL}`]);
  rmSync(plist, { force: true });
  return true;
}
