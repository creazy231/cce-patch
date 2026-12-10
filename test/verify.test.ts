// The verify lines the update gate trusts: every patch step answers to one, none may pass because
// its anchor is gone, and patchOne hands them back. Synthetic snippets only, never extension code.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { patchOne, sessionRowNames, sessionsListGated } from "../patch.ts";
import { ROWS } from "./fixtures/rows.ts";

describe("sessionsListGated (the mount's own props, bracket-matched)", () => {
  const filler = `a:"${"x".repeat(700)}",b:{c:[1,2,3]},`;

  test("finds the gate more than 600 characters after the mount", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},${filler}localSessions:z?S.listedSessions():[]})`, "Q")).toBe(true);
  });

  test("an unconditional list is not gated", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},${filler}localSessions:S.listedSessions()})`, "Q")).toBe(false);
  });

  test("only the props object's own key counts", () => {
    const code = `b(Q,{isOpen:!0,onClose:()=>{},opts:{localSessions:z?S.l():[]},localSessions:S.l()})`;
    expect(sessionsListGated(code, "Q")).toBe(false);
  });

  test("a wrapper's mount counts, other components don't", () => {
    expect(sessionsListGated(`b(W,{isOpen:!0,onClose:()=>{},localSessions:z?S.l():[]})`, "(?:Q|W)")).toBe(true);
    expect(sessionsListGated(`b(R,{isOpen:!0,onClose:()=>{},localSessions:z?S.l():[]})`, "Q")).toBeUndefined();
  });

  test("no forced mount: undefined, so the check fails instead of passing", () => {
    expect(sessionsListGated(`b(Q,{isOpen:z,onClose:()=>{},localSessions:S.l()})`, "Q")).toBeUndefined();
  });
});

describe("sessionRowNames", () => {
  for (const [version, code] of Object.entries(ROWS)) {
    test(`names the row component and its button's call (${version})`, () => {
      expect(sessionRowNames(code)).toEqual({ binding: "Rw", jsx: "J$" });
    });
  }

  test("undefined without a session row", () => {
    expect(sessionRowNames("var a=1;")).toBeUndefined();
  });
});

describe("patchOne's report", () => {
  let dir = "";
  let logSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cce-verify-"));
    mkdirSync(join(dir, "webview"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "9.9.9" }));
    writeFileSync(join(dir, "extension.js"), 'class P{run(){let A=[];if(this.options.effort)A.push("--effort",this.options.effort);return A}}');
    writeFileSync(join(dir, "webview", "index.js"), "var x=1;");
    writeFileSync(join(dir, "webview", "index.css"), ".a{color:red}");
    writeFileSync(join(dir, "webview", "newLook.css"), ".a{color:red}");
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  test("names every step's check, and fails the ones whose anchors are missing", () => {
    const report = patchOne(dir, "synthetic", false, false);
    const checks = new Map(report.checks);
    expect(checks.get("CLI runs at effort max")).toBe(true);
    expect(checks.get("effort picker defaults to max")).toBe(false);
    expect(checks.get("panel styled as a sidebar (index.css)")).toBe(false);
    expect(checks.get("panel look (index.css)")).toBe(false);
    expect(checks.get("panel styled as a sidebar (newLook.css)")).toBe(false);
    expect(checks.get("new look card → panel (newLook.css)")).toBe(false);
    expect(checks.get("sessions list not gated on the dropdown")).toBe(false);
    expect(checks.has("Connection tab style (index.css)")).toBe(false); // remote off
    expect(report.failed).toEqual(report.checks.filter(([, ok]) => !ok).map(([name]) => name));
    expect(report.failed).not.toContain("CLI runs at effort max");
  });

  test("the remote adds its own checks, per stylesheet", () => {
    const report = patchOne(dir, "synthetic", false, true);
    const names = report.checks.map(([name]) => name);
    expect(names).toContain("Connection tab style (index.css)");
    expect(names).toContain("Connection tab style (newLook.css)");
    expect(names).toContain("remote bridge hook (extension.js)");
  });
});
