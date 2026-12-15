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

  test("any condition with an empty list for a branch is a gate", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:z&&!q?S.l():[],x:1})`, "Q")).toBe(true);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:!z?[]:S.l(),x:1})`, "Q")).toBe(true);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:z ? S.l() : [ ]})`, "Q")).toBe(true);
  });

  test("any condition at the value's top level is a gate, whatever its empty branch is", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:z?S.l():Ve,x:1})`, "Q")).toBe(true);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:z?S.l():void 0})`, "Q")).toBe(true);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:z&&S.l(),x:1})`, "Q")).toBe(true);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:z?.5:1})`, "Q")).toBe(true);
  });

  test("optional chaining, a nullish or || default, and conditions inside calls or strings are no gate", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:S?.l?.()??[],x:1})`, "Q")).toBe(false);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:S.l()||[],x:1})`, "Q")).toBe(false);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:S.l(z?1:2,"a?b:c"),x:1})`, "Q")).toBe(false);
    // 2.1.220's list, sorted in place.
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:[...e.sessions.value].sort((P,te)=>te.t.value-P.t.value),x:1})`, "Q")).toBe(false);
  });

  test("a default for a missing list is no gate, and the value ends at the next key", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:S.l()??[],x:1})`, "Q")).toBe(false);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:S.l(),remoteSessions:z?S.r():[]})`, "Q")).toBe(false);
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},localSessions:[...S.l()].sort((a,b)=>a.t?1:-1),x:z?1:[]})`, "Q")).toBe(false);
  });

  test("a mount without the list's key: undefined (renamed, so nobody knows)", () => {
    expect(sessionsListGated(`b(Q,{isOpen:!0,onClose:()=>{},sessions:z?S.l():[]})`, "Q")).toBeUndefined();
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

  // The sessions list's CSS module and the dropdown's, as the bundle has them (minus `skip`).
  const LIST_CLASSES = ["root", "segmented", "tab", "tabActive", "tabIcon", "searchRow", "searchIcon", "searchInput", "content", "sessionsList",
    "sessionItem", "active", "sessionName", "actionButton", "actionIcon", "groupHeader", "groupChevron", "groupName", "groupCount", "dropTarget"];
  const modules = (skip: string[]) =>
    `var L={${LIST_CLASSES.filter((c) => !skip.includes(c)).map((c) => `${c}:"${c}_q1"`).join(",")}},D={overlay:"overlay_q1",dropdown:"dropdown_q1"};`;
  const atVersion = (version: string, skip: string[]) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version }));
    writeFileSync(join(dir, "webview", "index.js"), modules(skip));
    for (const f of ["index.js.bak", "index.css.bak", "newLook.css.bak"]) rmSync(join(dir, "webview", f), { force: true });
  };

  test("every class the panel's rules name is there: their lines pass", () => {
    atVersion("9.9.9", []);
    const checks = new Map(patchOne(dir, "synthetic", false, true).checks);
    expect(checks.get("panel look (index.css)")).toBe(true);
    expect(checks.get("new look card → panel (newLook.css)")).toBe(true);
    expect(checks.get("Connection tab style (index.css)")).toBe(true);
  });

  test("from 2.1.340 on, a class the rules name that's gone fails their line: a rename the patch hasn't followed", () => {
    atVersion("2.1.340", ["groupName"]);
    let checks = new Map(patchOne(dir, "synthetic", false, true).checks);
    expect(checks.get("panel look (index.css)")).toBe(false);
    // The new look keeps the card's own group headers: none of its rules name the class.
    expect(checks.get("panel look (newLook.css)")).toBe(true);
    expect(checks.get("new look card → panel (newLook.css)")).toBe(true);
    expect(checks.get("Connection tab style (index.css)")).toBe(true);
    atVersion("9.9.9", ["searchRow"]);
    checks = new Map(patchOne(dir, "synthetic", false, true).checks);
    expect(checks.get("Connection tab style (index.css)")).toBe(false);
    expect(checks.get("panel look (index.css)")).toBe(false);
    expect(checks.get("panel look (newLook.css)")).toBe(false);
  });

  test("before 2.1.340 a missing class only skips its rules (2.1.220 has no session groups)", () => {
    atVersion("2.1.220", ["groupHeader", "groupChevron", "groupName", "groupCount", "dropTarget"]);
    const checks = new Map(patchOne(dir, "synthetic", false, true).checks);
    expect(checks.get("panel look (index.css)")).toBe(true);
    expect(checks.get("new look card → panel (newLook.css)")).toBe(true);
  });

  test("without a readable version, every class counts", () => {
    atVersion("9.9.9", ["groupName"]);
    writeFileSync(join(dir, "package.json"), "{");
    expect(new Map(patchOne(dir, "synthetic", false, false).checks).get("panel look (index.css)")).toBe(false);
  });

  test("the remote adds its own checks, per stylesheet", () => {
    const report = patchOne(dir, "synthetic", false, true);
    const names = report.checks.map(([name]) => name);
    expect(names).toContain("Connection tab style (index.css)");
    expect(names).toContain("Connection tab style (newLook.css)");
    expect(names).toContain("remote bridge hook (extension.js)");
  });
});
