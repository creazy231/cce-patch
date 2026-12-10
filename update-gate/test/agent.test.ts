import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AGENT_LABEL, agentInstalled, agentPlist, agentPlistPath, agentWatchPaths, installAgent, uninstallAgent } from "../lib/agent.ts";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cce-agent-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const options = () => ({
  bun: "/Users/me/.bun/bin/bun",
  script: "/Volumes/Disk & Co/cce-patch/update-gate/update.ts",
  repo: "/Volumes/Disk & Co/cce-patch",
  watch: ["/Users/me/.vscode-insiders/extensions", "/Users/me/.vscode-insiders/extensions/extensions.json"],
  log: "/Users/me/Library/Logs/cce-patch/update-gate.log",
});

describe("agentPlist", () => {
  test("runs the gate with absolute paths, hourly, at login and when the extensions change", () => {
    const xml = agentPlist(options());
    expect(xml).toContain(`<key>Label</key>\n  <string>${AGENT_LABEL}</string>`);
    expect(xml).toContain("<string>/Users/me/.bun/bin/bun</string>\n    <string>/Volumes/Disk &amp; Co/cce-patch/update-gate/update.ts</string>\n    <string>run</string>");
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>StartInterval</key>\n  <integer>3600</integer>");
    expect(xml).toContain("<string>/Users/me/.vscode-insiders/extensions/extensions.json</string>");
    // Standard, not Background: launchd throttles a background job's CPU and I/O, and the smoke test's headless browser has deadlines.
    expect(xml).toContain("<key>ProcessType</key>\n  <string>Standard</string>");
    expect(xml).toContain("<key>PATH</key>\n    <string>/usr/bin:/bin:/usr/sbin:/sbin</string>");
    expect(xml.match(/update-gate\.log/g)?.length).toBe(2);
  });

  test.skipIf(!existsSync("/usr/bin/plutil"))("is a valid property list", () => {
    const file = join(home, "agent.plist");
    writeFileSync(file, agentPlist(options()));
    const lint = spawnSync("/usr/bin/plutil", ["-lint", file], { encoding: "utf8" });
    expect(lint.stdout).toContain("OK");
  });
});

describe("agentWatchPaths", () => {
  test("each extensions folder and its extensions.json, and the repo's commit log when there is one", () => {
    const repo = join(home, "repo");
    expect(agentWatchPaths(["/a/extensions"], repo)).toEqual(["/a/extensions", "/a/extensions/extensions.json"]);
    mkdirSync(join(repo, ".git", "logs"), { recursive: true });
    writeFileSync(join(repo, ".git", "logs", "HEAD"), "");
    expect(agentWatchPaths(["/a/extensions", "/b/extensions"], repo)).toEqual([
      "/a/extensions",
      "/a/extensions/extensions.json",
      "/b/extensions",
      "/b/extensions/extensions.json",
      join(repo, ".git", "logs", "HEAD"),
    ]);
  });
});

describe("installAgent / uninstallAgent", () => {
  const uid = process.getuid!();
  const local = () => ({ ...options(), log: join(home, "Library", "Logs", "cce-patch", "update-gate.log") });

  test("writes the plist and creates the log folder, then boots the old agent out and the new one in", () => {
    const calls: string[][] = [];
    installAgent(local(), (args) => {
      calls.push(args);
      return { status: args[0] === "bootout" ? 3 : 0, output: "" };
    }, home);
    expect(agentInstalled(home)).toBe(true);
    expect(readFileSync(agentPlistPath(home), "utf8")).toBe(agentPlist(local()));
    expect(existsSync(join(home, "Library", "Logs", "cce-patch"))).toBe(true);
    expect(calls).toEqual([
      ["bootout", `gui/${uid}/${AGENT_LABEL}`],
      ["bootstrap", `gui/${uid}`, agentPlistPath(home)],
    ]);
  });

  test("a bootstrap that fails right after the bootout is tried again; one that keeps failing throws", () => {
    let bootstraps = 0;
    const slept: number[] = [];
    installAgent(local(), (args) => {
      if (args[0] !== "bootstrap") return { status: 0, output: "" };
      return ++bootstraps < 3 ? { status: 5, output: "Bootstrap failed: 5: Input/output error" } : { status: 0, output: "" };
    }, home, (ms) => slept.push(ms));
    expect(bootstraps).toBe(3);
    expect(slept).toEqual([1000, 1000]);
    expect(() => installAgent(local(), () => ({ status: 5, output: "Bootstrap failed: 5: Input/output error" }), home, () => {})).toThrow("Bootstrap failed");
  });

  test("uninstall boots it out and removes the plist; without one it does nothing", () => {
    const calls: string[][] = [];
    const launchctl = (args: string[]) => {
      calls.push(args);
      return { status: 0, output: "" };
    };
    expect(uninstallAgent(launchctl, home)).toBe(false);
    expect(calls).toEqual([]);
    installAgent(local(), launchctl, home);
    calls.length = 0;
    expect(uninstallAgent(launchctl, home)).toBe(true);
    expect(calls).toEqual([["bootout", `gui/${uid}/${AGENT_LABEL}`]]);
    expect(agentInstalled(home)).toBe(false);
  });
});
