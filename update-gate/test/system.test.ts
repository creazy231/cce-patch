import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { featureNames, notify, patcherStatus } from "../lib/system.ts";

describe("patcherStatus", () => {
  let repo = "";
  const git = (...args: string[]) => {
    const r = spawnSync("/usr/bin/git", ["-C", repo, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "cce-patcher-"));
    for (const dir of ["remote-bridge/lib", "remote-bridge/test", "update-gate/lib", "update-gate/test", "remote-app", "claude-commit"]) mkdirSync(join(repo, dir), { recursive: true });
    for (const file of ["patch.ts", "remote-bridge/bridge.js", "remote-bridge/lib/a.js", "remote-bridge/test/a.test.ts", "update-gate/lib/gate.ts", "update-gate/test/gate.test.ts", "remote-app/app.ts", "claude-commit/install.ts", "README.md"])
      writeFileSync(join(repo, file), "1");
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  test("clean, with the last commit that touched the patcher as fingerprint", () => {
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "2");
    git("commit", "-q", "-am", "docs");
    expect(patcherStatus(repo)).toEqual({ clean: true, dirty: [], fingerprint: head });
  });

  test("a changed or new patcher file makes it dirty", () => {
    writeFileSync(join(repo, "patch.ts"), "2");
    writeFileSync(join(repo, "remote-bridge/lib/new.js"), "1");
    const status = patcherStatus(repo);
    expect(status.clean).toBe(false);
    expect(status.dirty.sort()).toEqual(["patch.ts", "remote-bridge/lib/new.js"]);
  });

  test("tests, the phone app and docs don't count", () => {
    writeFileSync(join(repo, "update-gate/test/gate.test.ts"), "2");
    writeFileSync(join(repo, "remote-bridge/test/a.test.ts"), "2");
    writeFileSync(join(repo, "remote-app/app.ts"), "2");
    writeFileSync(join(repo, "README.md"), "2");
    expect(patcherStatus(repo).clean).toBe(true);
  });

  test("a git that fails makes the gate wait, with what git said: it can't tell committed from edited", () => {
    const status = patcherStatus(repo, "/usr/bin/false");
    expect(status.clean).toBe(false);
    expect(status.dirty).toEqual([]);
    expect(status.error).toMatch(/^git status failed/);
    expect(patcherStatus(repo, "/nonexistent/git").error).toMatch(/^git status failed: .*ENOENT/);
  });

  test("outside git: clean, fingerprint from the files' contents", () => {
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    const a = patcherStatus(repo);
    expect(a.clean).toBe(true);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(repo, "update-gate/lib/gate.ts"), "2");
    expect(patcherStatus(repo).fingerprint).not.toBe(a.fingerprint);
    writeFileSync(join(repo, "update-gate/test/gate.test.ts"), "3");
    expect(patcherStatus(repo).fingerprint).toBe(patcherStatus(repo).fingerprint);
  });
});

describe("notify", () => {
  test("hands osascript the text with quotes and backslashes escaped", () => {
    const calls: [string, string[]][] = [];
    notify('2.1.342 "held"', "a \\ b", (cmd, args) => calls.push([cmd, args]));
    expect(calls).toEqual([["/usr/bin/osascript", ["-e", 'display notification "a \\\\ b" with title "Claude Code" subtitle "2.1.342 \\"held\\""']]]);
  });

  test("a failing runner doesn't throw", () => {
    expect(() =>
      notify("x", "y", () => {
        throw new Error("no GUI");
      }),
    ).not.toThrow();
  });
});

describe("featureNames", () => {
  test("German names for the features, once each, unknown lines as they are", () => {
    expect(featureNames(["status dot injected", "status dots follow the session (smoke)", "panel look (index.css)", "panel look (newLook.css)", "something new"])).toBe(
      "Status-Punkte, Panel-Layout, something new",
    );
  });
});
