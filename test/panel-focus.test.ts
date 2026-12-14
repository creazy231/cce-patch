// 2.1.347's sessions dropdown, in the new look, puts the focus back in its search field whenever
// the window gets the focus while nothing has it. The panel is always open, so it must never add
// that listener. Synthetic snippets in the bundle's shape only, never extension code.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { patchOne } from "../patch.ts";

const LINE = "window focus not pulled into the panel";

// The 2.1.347 refocus effect, as the bundle has it (`F` starts with the open state `e`).
const REFOCUS_347 =
  'let F=e&&y!==void 0;L(()=>{if(!F)return;function G(){if(document.activeElement===document.body&&!Zr())W.current?.querySelector("input")?.focus()}' +
  'return window.addEventListener("focus",G),()=>window.removeEventListener("focus",G)},[F]);';

/** The dropdown component around `effects`, its CSS module and its mount, in the bundle's shape. */
const bundle = (effects: string, after = "") =>
  'var D={overlay:"overlay_q1",dropdown:"dropdown_q1"};' +
  "function Dd({isOpen:e,onClose:n,onDeleteSession:y}){xe();let W=T(null);L(()=>{if(e)n()},[e]);" +
  effects +
  'if(!e)return null;return d("div",{children:[d("div",{className:D.overlay}),d("div",{className:D.dropdown,ref:W,children:"list"})]})}' +
  "function App(){return d(Dd,{isOpen:z,onClose:()=>q(!1),onDeleteSession:u})}" +
  after;

/** The source of `function NAME(…){…}` in `code` (synthetic code: no braces in strings). */
function fnSource(code: string, name: string): string {
  const start = code.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`no function ${name}`);
  const open = code.indexOf("){", start) + 1;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(start, i + 1);
  }
  throw new Error(`function ${name} doesn't close`);
}

/** Renders the component open, its effects run at once; the window listeners it added, by type. */
function windowListenersWhenOpen(code: string, name = "Dd"): string[] {
  const added: string[] = [];
  const body = {};
  const env: Record<string, unknown> = {
    D: { overlay: "overlay_q1", dropdown: "dropdown_q1" },
    xe: () => {},
    T: (v: unknown) => ({ current: v }),
    L: (fn: () => unknown) => void fn(),
    d: () => null,
    Zr: () => undefined,
    window: { addEventListener: (type: string) => added.push(type), removeEventListener: () => {} },
    document: { activeElement: body, body },
  };
  const component = new Function(...Object.keys(env), `${fnSource(code, name)};return ${name};`)(...Object.values(env));
  component({ isOpen: true, onClose: () => {}, onDeleteSession: () => {} });
  return added;
}

describe("the panel and the window's focus (2.1.347+)", () => {
  let dir = "";
  let logSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cce-focus-"));
    mkdirSync(join(dir, "webview"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "9.9.9" }));
    writeFileSync(join(dir, "extension.js"), 'class P{run(){let A=[];if(this.options.effort)A.push("--effort",this.options.effort);return A}}');
    writeFileSync(join(dir, "webview", "index.css"), ".a{color:red}");
    writeFileSync(join(dir, "webview", "newLook.css"), ".a{color:red}");
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Patches `code` as the webview bundle: the patched bundle and the verify lines. */
  const patch = (code: string) => {
    writeFileSync(join(dir, "webview", "index.js"), code);
    const checks = new Map(patchOne(dir, "synthetic", false, false).checks);
    return { code: readFileSync(join(dir, "webview", "index.js"), "utf8"), checks };
  };

  test("the harness sees the original's listener: open, it listens for the window's focus", () => {
    expect(windowListenersWhenOpen(bundle(REFOCUS_347))).toEqual(["focus"]);
  });

  test("patched, the always-open panel adds no window focus listener, and the line passes", () => {
    const { code, checks } = patch(bundle(REFOCUS_347));
    expect(windowListenersWhenOpen(code)).toEqual([]);
    expect(checks.get(LINE)).toBe(true);
  });

  test("the effect's condition may be the open state itself", () => {
    const own = REFOCUS_347.replace("let F=e&&y!==void 0;", "").replace("if(!F)return;", "if(!e)return;").replace(",[F]);", ",[e]);");
    const { code, checks } = patch(bundle(own));
    expect(windowListenersWhenOpen(code)).toEqual([]);
    expect(checks.get(LINE)).toBe(true);
  });

  test("a dropdown without the effect (2.1.346 and older): the line passes", () => {
    const { checks } = patch(bundle(""));
    expect(checks.get(LINE)).toBe(true);
  });

  test("a window focus listener in the dropdown in another shape fails the line", () => {
    const other =
      'L(()=>{if(!e)return;let G=()=>W.current?.querySelector("input")?.focus();window.addEventListener("focus",G);return()=>window.removeEventListener("focus",G)},[e]);';
    const { checks } = patch(bundle(other));
    expect(checks.get(LINE)).toBe(false);
  });

  test("an effect whose condition isn't the open state is left alone and fails the line", () => {
    const unrelated = REFOCUS_347.replace("let F=e&&y!==void 0;", "let F=y!==void 0;");
    const { code, checks } = patch(bundle(unrelated));
    expect(windowListenersWhenOpen(code)).toEqual(["focus"]);
    expect(checks.get(LINE)).toBe(false);
  });

  test("another component's window focus listener is left alone and doesn't count", () => {
    const elsewhere = 'function Other(){L(()=>{if(!k)return;function G(){x.focus()}return window.addEventListener("focus",G),()=>window.removeEventListener("focus",G)},[k])}';
    const { code, checks } = patch(bundle(REFOCUS_347, elsewhere));
    expect(fnSource(code, "Other")).toBe(elsewhere);
    expect(checks.get(LINE)).toBe(true);
  });
});
