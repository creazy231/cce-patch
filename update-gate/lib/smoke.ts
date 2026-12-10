/**
 * The smoke test: the real webview, original and patched, in a headless Chromium browser over
 * the DevTools protocol. The webview boots without VS Code given a stub `acquireVsCodeApi`,
 * `#root` and `#claude-error`: it starts (`CLAUDE_PANEL_STARTED`) and renders the chat's layout,
 * and the patched one the docked sessions panel in it. The session row is then rendered on its own, through
 * five names this file finds in the bundle, to watch the status dot follow a session.
 *
 * Every finding is relative to the original: what the original can't do either (start, render a
 * row) is a warning, not a failure, so a stub that no longer fits a new version doesn't hold it.
 */
import { spawn } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { APP_LAYOUT_RE, sessionRowNames } from "../../patch.ts";
import type { SmokeResult } from "./check.ts";

export interface SmokeNames {
  row: string;
  signal: string;
  session: string;
  react: string;
  jsx: string;
}

/** What one page showed. `row` is missing where the row test didn't run (new look, names not found). */
export interface PageReport {
  started: boolean;
  /**
   * The chat's layout rendered: the app layout's body, which the patch lays out as a row around
   * the chat and the panel (where the bundle doesn't name it, anything in `#root`). The message
   * field is no sign: the stub page never gets that far.
   */
  host: boolean;
  errors: string[];
  sash: boolean;
  docked: boolean;
  rowLayout: boolean;
  connectionTab: boolean;
  row?: { rendered: boolean; steps?: [string, string | null, boolean][]; error?: string; skipped?: string };
}

/**
 * The names the row test needs, from the original bundle (the patch renames nothing, and a patch
 * that lost the dot must not lose the test with it): the row component and the call that makes
 * its button, the signal constructor, the session class and React DOM. Undefined when any is missing.
 */
export function findSmokeNames(original: string): SmokeNames | undefined {
  const row = sessionRowNames(original);
  const signal = original.match(/[{;,\s]busy=([\w$]+)\(!1\)/)?.[1];
  const session = original.match(/static fromServer\([^]{0,300}?new ([\w$]+)\(/)?.[1];
  const react = original.match(/(?<![\w$.])([\w$]+)\.createRoot\([^;]{0,200}?\)\.render\(/)?.[1];
  return row && signal && session && react ? { row: row.binding, signal, session, react, jsx: row.jsx } : undefined;
}

/** The sessions dropdown's class (the element the patch docks as the panel). */
export function panelClass(original: string): string | undefined {
  return original.match(/overlay:"overlay_\w+",dropdown:"(dropdown_\w+)"/)?.[1];
}

/** The app layout body's class (the element the patch docks the panel in), found as the patch finds it. */
export function hostClass(original: string): string | undefined {
  return original.match(APP_LAYOUT_RE)?.[4];
}

/** The findings for one look: the patched page against the original. */
export function judge(orig: PageReport, patched: PageReport, look: "default" | "new", remote: boolean): { failed: string[]; warnings: string[] } {
  const failed: string[] = [];
  const warnings: string[] = [];
  const suffix = look === "new" ? " with the new look" : "";
  if (!orig.started) {
    warnings.push(`boot test inconclusive${suffix}: the original webview didn't start either`);
    return { failed, warnings };
  }
  if (!patched.started) failed.push(`webview starts${suffix} (smoke)`);
  const newErrors = patched.errors.filter((e) => !orig.errors.includes(e));
  if (newErrors.length > 0) {
    failed.push(`no new errors in the webview${suffix} (smoke)`);
    for (const e of newErrors.slice(0, 3)) warnings.push(`new error in the patched webview: ${e.slice(0, 300)}`);
  }
  // The panel lives in the chat's layout: where the original doesn't render that, the stub no longer fits.
  if (!orig.host) warnings.push(`panel test inconclusive${suffix}: the original didn't render the chat's layout`);
  else {
    if (!(patched.sash && patched.docked && patched.rowLayout)) failed.push(`panel docked in the chat${suffix} (smoke)`);
    if (look === "default" && remote && !patched.connectionTab) failed.push("Connection tab shown (smoke)");
  }
  if (look === "default") {
    if (!orig.row) warnings.push("row test skipped: names not found in the bundle");
    else if (!orig.row.rendered) warnings.push(`row test skipped: ${orig.row.error ?? "the original row didn't render"}`);
    else {
      const wrong = (patched.row?.steps ?? []).filter(([, , ok]) => !ok);
      if (patched.row?.skipped) warnings.push(`row test step skipped: ${patched.row.skipped}`);
      if (!patched.row?.rendered || patched.row.error || wrong.length > 0 || !patched.row.steps?.length) {
        failed.push("status dots follow the session (smoke)");
        if (patched.row?.error) warnings.push(`row test: ${patched.row.error.slice(0, 300)}`);
        for (const [step, status] of wrong) warnings.push(`status dot at ${step}: ${status ?? "none"}`);
      }
    }
  }
  return { failed, warnings };
}

export function findBrowser(): string | undefined {
  const apps = ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium", "Brave Browser.app/Contents/MacOS/Brave Browser", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
  const candidates = [process.env.CCE_SMOKE_BROWSER, ...apps.map((a) => join("/Applications", a)), ...apps.map((a) => join(homedir(), "Applications", a))];
  return candidates.find((c): c is string => !!c && existsSync(c));
}

// ── The pages ──

const page = (newLook: boolean) => `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head>
<body${newLook ? ' data-look="new"' : ""}><pre id="claude-error"></pre><div id="root"></div>
<script>
window.__errors=[];
addEventListener("error",function(e){__errors.push(String(e.message||e))});
addEventListener("unhandledrejection",function(e){__errors.push("unhandled rejection: "+String(e.reason&&e.reason.message||e.reason))});
window.__posted=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){__posted.push(m)},getState:function(){},setState:function(){}}};
window.IS_SIDEBAR=true;window.IS_FULL_EDITOR=false;window.IS_SESSION_LIST_ONLY=false;
</script>
<script type="module" src="index.js"></script>
</body></html>`;

/** In the page: the panel, after boot. */
const PANEL_REPORT = (panel: string | undefined, host: string | undefined) => `(() => {
  const sash = document.querySelector(".cce-sash");
  const el = ${panel ? `document.querySelector(${JSON.stringify("." + panel)})` : "sash && sash.nextElementSibling"};
  const rect = el ? el.getBoundingClientRect() : null;
  return JSON.stringify({
    started: !!window.CLAUDE_PANEL_STARTED,
    host: !!document.querySelector(${JSON.stringify(host ? "#root ." + host : "#root > *")}),
    errors: window.__errors || [],
    sash: !!sash,
    docked: !!el && getComputedStyle(el).position === "relative" && rect.width >= 100 && rect.height > 0,
    rowLayout: !!sash && !!sash.parentElement && getComputedStyle(sash.parentElement).flexDirection === "row",
    connectionTab: [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Connection"),
  });
})()`;

/** In the page: render the real session row and walk a session through its states. */
const ROW_TEST = `(async () => {
  const S = window.__cceSmoke;
  if (!S) return JSON.stringify({ rendered: false, error: window.__cceSmokeError || "names not exposed" });
  const tick = () => new Promise((r) => setTimeout(r, 80));
  const out = { rendered: false, steps: [] };
  let root;
  try {
    const stub = (t) => new Proxy(t, { get(o, k) { if (k in o) return o[k]; if (k === "then" || typeof k === "symbol") return undefined; return (o[k] = S.signal(undefined)); } });
    const s = S.Session.fromServer({ id: "cce-smoke-1", summary: "Smoke test", lastActivity: Date.now(), lastModified: Date.now() }, () => new Promise(() => {}), stub({}));
    const host = document.createElement("div");
    host.id = "cce-smoke-row";
    document.body.append(host);
    root = S.react.createRoot(host);
    const props = (isActive) => ({ session: s, id: "cce-smoke-row", index: 0, refs: new Map(), actions: { current: {} }, isActive,
      isHighlighted: false, isSelected: false, isRenaming: false, titleAtRenameStart: "", searchQuery: "", foundLine: undefined,
      age: "1m", openState: undefined, liveElsewhere: undefined, draggable: false, canRename: false, canArchive: false,
      canUnarchive: false, canOpenInNewWindow: false, currentCwd: "/" });
    root.render(S.jsx(S.row, props(false)));
    await tick();
    out.rendered = !!host.querySelector("button");
    if (!out.rendered) return JSON.stringify(out);
    const step = (name, expected) => {
      const dot = host.querySelector(".cce-status-dot");
      const status = dot ? dot.getAttribute("data-status") : null;
      out.steps.push([name, status, !!dot && dot.parentElement.firstElementChild === dot && dot.parentElement.tagName === "BUTTON" && status === expected]);
    };
    step("idle, not viewed", "seen");
    s.busy.value = true; await tick(); step("busy", "running");
    s.busy.value = false; await tick(); step("stopped while another session is viewed", "done");
    root.render(S.jsx(S.row, props(true))); await tick(); step("viewed", "seen");
    root.render(S.jsx(S.row, props(false))); await tick();
    // A prompt reaches the session through its connection, the part of the host this test knows
    // least: an exception while faking one says more about the fake than about the patch.
    try {
      const requests = S.signal([]);
      // Fields it doesn't fake are missing, as on a connection that hasn't loaded them (\`?.\` reads stop there).
      s.connection.value = new Proxy({ permissionRequests: requests }, { get(o, k) { return o[k]; } }); await tick();
      requests.value = [{ requestId: "p1", toolName: "Bash", inputs: {}, channelId: s.claudeChannelId }]; await tick();
    } catch (e) {
      out.skipped = "permission request: " + String((e && e.message) || e).slice(0, 300);
      return JSON.stringify(out);
    }
    step("permission request", "waiting");
  } catch (e) {
    out.error = String((e && e.stack) || e).slice(0, 800);
  } finally {
    try { root && root.unmount(); } catch {}
  }
  return JSON.stringify(out);
})()`;

// ── A minimal DevTools protocol client ──

interface Cdp {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  evaluate(expression: string): Promise<any>;
  close(): void;
}

/** Every wait on the browser is bounded: a run never hangs on it. */
async function connectPage(port: number, commandTimeoutMs: number): Promise<Cdp> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10_000) });
  const list = (await res.json()) as { type: string; webSocketDebuggerUrl: string }[];
  const target = list.find((t) => t.type === "page");
  if (!target) throw new Error("the browser has no page");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("no DevTools connection within 10 s"));
      try {
        ws.close();
      } catch {}
    }, 10_000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("no DevTools connection"));
    };
  });
  let id = 0;
  const waiting = new Map<number, (msg: any) => void>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && waiting.has(msg.id)) {
      waiting.get(msg.id)!(msg);
      waiting.delete(msg.id);
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => {
        waiting.delete(n);
        reject(new Error(`${method} timed out`));
      }, commandTimeoutMs);
      waiting.set(n, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const evaluate = async (expression: string) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.error) throw new Error(JSON.stringify(r.error));
    if (r.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text).slice(0, 500));
    return r.result?.result?.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

async function launch(browser: string, profile: string) {
  const proc = spawn(browser, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--use-mock-keychain", "--password-store=basic", "--disable-extensions", "--disable-background-networking", "--disable-sync",
    "--window-size=1200,800", "about:blank",
  ], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  let port = 0;
  for (let i = 0; i < 150 && !port; i++) {
    await Bun.sleep(100);
    try {
      port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    } catch {}
  }
  const close = async () => {
    proc.kill();
    await Promise.race([exited, Bun.sleep(5000)]);
  };
  if (!port) {
    await close();
    throw new Error("the browser didn't open its DevTools port");
  }
  return { port, close };
}

async function loadPage(cdp: Cdp, url: string): Promise<void> {
  await cdp.send("Page.navigate", { url });
  const deadline = Date.now() + 15_000;
  let erroredAt = 0;
  while (Date.now() < deadline) {
    await Bun.sleep(150);
    const s = JSON.parse(
      (await cdp.evaluate(`JSON.stringify({ href: location.href, started: !!window.CLAUDE_PANEL_STARTED, kids: (document.querySelector("#root") || {}).childElementCount || 0, errors: (window.__errors || []).length })`)) ?? "{}",
    );
    if (s.href !== url) continue;
    if (s.started && s.kids > 0) break;
    if (s.errors > 0) {
      erroredAt ||= Date.now();
      if (Date.now() - erroredAt > 2000) break;
    }
  }
  await Bun.sleep(600); // effects after the first render (the panel's layout, the tab row)
}

const blank = (said: string): PageReport => ({ started: false, host: false, errors: [said], sash: false, docked: false, rowLayout: false, connectionTab: false });

/**
 * Runs the pages; the browser and the server are gone when it returns. A patched page that stops
 * answering (a loop, a hang) fails as one that doesn't start, and the pages after it aren't run;
 * the original not answering says nothing about the patch: the default look's ends the test, the
 * new look's leaves that look untested. (`commandTimeoutMs`: how long one DevTools command may take.)
 */
export const smokeTest = async (sandbox: string, remote: boolean, { commandTimeoutMs = 30_000 }: { commandTimeoutMs?: number } = {}): Promise<SmokeResult> => {
  const browser = findBrowser();
  if (!browser) return { ran: false, failed: [], warnings: ["smoke test skipped: no Chromium browser in /Applications"] };
  const read = (f: string) => (existsSync(join(sandbox, "webview", f)) ? readFileSync(join(sandbox, "webview", f), "utf8") : undefined);
  const origJs = read("index.js.bak") ?? read("index.js");
  const patchedJs = read("index.js");
  if (!origJs || !patchedJs) return { ran: false, failed: [], warnings: ["smoke test skipped: no webview bundle"] };

  const names = findSmokeNames(origJs);
  const expose = names
    ? `\n;try{window.__cceSmoke={row:${names.row},signal:${names.signal},Session:${names.session},react:${names.react},jsx:${names.jsx}}}catch(e){window.__cceSmokeError=String(e)}\n`
    : "";
  const variants: Record<string, { js: string; css: string; look: "default" | "new" }> = {
    orig: { js: origJs, css: read("index.css.bak") ?? read("index.css") ?? "", look: "default" },
    patched: { js: patchedJs, css: read("index.css") ?? "", look: "default" },
  };
  if (read("newLook.css") !== undefined) {
    variants["orig-new"] = { js: origJs, css: read("newLook.css.bak") ?? read("newLook.css")!, look: "new" };
    variants["patched-new"] = { js: patchedJs, css: read("newLook.css")!, look: "new" };
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const [, variant, file] = new URL(req.url).pathname.split("/");
      const v = variants[variant];
      if (!v) return new Response("not found", { status: 404 });
      if (!file) return new Response(page(v.look === "new"), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (file === "index.js") return new Response(v.js + expose, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      if (file === "style.css") return new Response(v.css, { headers: { "content-type": "text/css; charset=utf-8" } });
      return new Response("not found", { status: 404 });
    },
  });
  const profile = mkdtempSync(join(tmpdir(), "cce-smoke-browser-"));
  let chrome: { port: number; close(): Promise<void> } | undefined;
  try {
    chrome = await launch(browser, profile);
    const cdp = await connectPage(chrome.port, commandTimeoutMs);
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
      const result: SmokeResult = { ran: true, failed: [], warnings: [] };
      const reports: Record<string, PageReport> = {};
      for (const [name, v] of Object.entries(variants)) {
        try {
          await loadPage(cdp, `http://127.0.0.1:${server.port}/${name}/`);
          const report: PageReport = JSON.parse(await cdp.evaluate(PANEL_REPORT(panelClass(origJs), hostClass(origJs))));
          if (v.look === "default" && names && report.started) report.row = JSON.parse(await cdp.evaluate(ROW_TEST));
          reports[name] = report;
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          if (name === "orig") throw new Error(`the original webview stopped answering: ${why}`);
          if (name === "orig-new") {
            result.warnings.push(`new look test skipped: the original stopped answering (${why})`);
            break;
          }
          reports[name] = blank(`the page stopped answering: ${why}`);
          result.warnings.push(`the patched webview${v.look === "new" ? " with the new look" : ""} stopped answering: ${why}`);
          break;
        }
      }
      const add = (r: { failed: string[]; warnings: string[] }) => {
        for (const f of r.failed) if (!result.failed.includes(f)) result.failed.push(f);
        for (const w of r.warnings) if (!result.warnings.includes(w)) result.warnings.push(w);
      };
      if (reports.patched) add(judge(reports.orig, reports.patched, "default", remote));
      if (reports["orig-new"] && reports["patched-new"]) add(judge(reports["orig-new"], reports["patched-new"], "new", remote));
      return result;
    } finally {
      cdp.close();
    }
  } finally {
    await chrome?.close();
    server.stop(true);
    rmSync(profile, { recursive: true, force: true });
  }
};
