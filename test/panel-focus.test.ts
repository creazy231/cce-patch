// 2.1.347's sessions dropdown, in the new look, puts the focus back in its search field whenever
// the window gets the focus while nothing has it. The panel is always open, so it must never add
// that listener. And an editor tab (2.1.354+) gives the focus back to the field that had it when the
// tab was left: never to one of the panel's. Synthetic snippets in the bundle's shape only, never extension code.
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

// 2.1.354+: in an editor tab, leaving the tab notes the text field that had the focus, and window.focus(),
// which VS Code calls on the way back, gives it the focus again.
const MEMORY_354 =
  `function Mem(e,t){let n,o;e.addEventListener("focusout",({target:a})=>{if(n=a instanceof HTMLElement&&!a.matches('[aria-label="Message input"]')&&a.matches(':read-write, [role="textbox"]')?a:void 0,` +
  "clearTimeout(o),e.document.hasFocus())o=setTimeout(()=>n=void 0,50)},!0);let r=e.focus.bind(e);" +
  "e.focus=()=>{if(r(),t()&&e.document.activeElement===e.document.body)n?.focus({preventScroll:!0})}}";

type Place = "the panel's search" | "the chat's find" | "the message box";

/** Leaves the tab with the focus in `place` and comes back: what window.focus() gives the focus to. */
function comeBackTo(code: string, place: Place, name = "Mem"): Place | undefined {
  let focused: Place | undefined;
  class HTMLElement {
    matches = (selector: string) => (selector.startsWith("[aria-label=") ? place === "the message box" : selector.startsWith(":read-write"));
    closest = (selector: string) => (selector === ".dropdown_q1" && place === "the panel's search" ? this : null);
    focus = () => void (focused = place);
  }
  const listeners: Record<string, (event: unknown) => void> = {};
  const body = {};
  const win = {
    addEventListener: (type: string, listener: (event: unknown) => void) => void (listeners[type] = listener),
    document: { hasFocus: () => false, activeElement: body, body },
    focus: () => {},
  };
  const remember = new Function("HTMLElement", "setTimeout", "clearTimeout", `${fnSource(code, name)};return ${name};`)(HTMLElement, () => 0, () => {});
  remember(win, () => true);
  listeners.focusout({ target: new HTMLElement() });
  win.focus();
  return focused;
}

describe("an editor tab gives the focus back (2.1.354+)", () => {
  let dir = "";
  let logSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cce-focus-"));
    mkdirSync(join(dir, "webview"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "claude-code", publisher: "Anthropic", version: "9.9.9" }));
    writeFileSync(join(dir, "extension.js"), "var x=1;");
    writeFileSync(join(dir, "webview", "index.css"), ".a{color:red}");
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  const patch = (after: string) => {
    writeFileSync(join(dir, "webview", "index.js"), bundle("", after));
    const checks = new Map(patchOne(dir, "synthetic", false, false).checks);
    return { code: readFileSync(join(dir, "webview", "index.js"), "utf8"), line: checks.get(LINE) };
  };

  test("the harness sees the original's memory: the panel's search gets the focus back, the message box is left to the app", () => {
    expect(comeBackTo(MEMORY_354, "the panel's search")).toBe("the panel's search");
    expect(comeBackTo(MEMORY_354, "the chat's find")).toBe("the chat's find");
    expect(comeBackTo(MEMORY_354, "the message box")).toBeUndefined();
  });

  test("patched, the panel's fields are left out, the chat's are not, and the line passes", () => {
    const { code, line } = patch(MEMORY_354);
    expect(comeBackTo(code, "the panel's search")).toBeUndefined();
    expect(comeBackTo(code, "the chat's find")).toBe("the chat's find");
    expect(comeBackTo(code, "the message box")).toBeUndefined();
    expect(line).toBe(true);
  });

  test("a window.focus() that gives the focus to a field in another shape fails the line", () => {
    const other = "function Mem(e){let n,r=e.focus.bind(e);e.document.addEventListener(\"focusin\",(a)=>{n=a.target}),e.focus=()=>{r(),n?.focus({preventScroll:!0})}}";
    const { code, line } = patch(other);
    expect(fnSource(code, "Mem")).toBe(other);
    expect(line).toBe(false);
  });

  test("a window.focus() that moves no focus (the chat's Find has one) doesn't count", () => {
    const find = "function Find(e){let i=!1,f=e.focus.bind(e);e.focus=()=>{i=!1,f()}}";
    const { code, line } = patch(find);
    expect(fnSource(code, "Find")).toBe(find);
    expect(line).toBe(true);
  });
});
