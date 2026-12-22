#!/usr/bin/env bun
/**
 * Claude Code Extension Patch
 * Makes the sessions list permanently visible alongside the chat (80/20 split)
 * adds colored status dots to each session, defaults reasoning effort to max,
 * and keeps each session's unsent draft (text, @-mentions, attachments).
 *
 * Status dots:
 *   🟢 green  = job done, not yet viewed
 *   🔵 blue   = running
 *   🟠 orange = waiting for input (needs interaction)
 *   ⚫ gray   = job done and viewed
 *
 * It also installs the Claude commit message button (the companion extension in claude-commit/)
 * into the same editors; --revert uninstalls it, --no-commit-button leaves it alone.
 *
 * Phone remote (remote-bridge/): a Connection tab next to Local and Web in the sessions panel,
 * which connects this Mac to Tailscale so the CCE Remote web app (remote-app/) can control the
 * sessions from a phone. The bridge is copied into the extension (cce-remote/) and hooked into
 * extension.js; it stays off until "Connect with Tailscale" is clicked. --no-remote leaves it out.
 * --revert also turns remote access off (~/.cce-remote/state.json) and `tailscale serve` with it.
 *
 * Usage: bun run patch.ts [--revert] [--no-commit-button] [--no-remote]
 */

import { readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync, renameSync, rmSync } from "fs";
import { basename, join } from "path";
import { homedir } from "os";
import { installCommitButton } from "./claude-commit/install.ts";
import {
  type Edit,
  REMOTE_DIR,
  applyEdits,
  findClose,
  installRemoteBridge,
  patchConnectionCss,
  patchExtensionRemote,
  patchWebviewConnection,
  removeRemoteBridge,
  scanToClose,
  turnChromeAutoAcceptOff,
  turnRemoteAccessOff,
} from "./remote-bridge/install.ts";
import { agentInstalled, uninstallAgent } from "./update-gate/lib/agent.ts";

export const EDITOR_CONFIGS = [
  { label: "VS Code Insiders", extDir: join(homedir(), ".vscode-insiders", "extensions") },
  { label: "VS Code",          extDir: join(homedir(), ".vscode", "extensions") },
  { label: "Cursor",           extDir: join(homedir(), ".cursor", "extensions") },
  { label: "VSCodium",         extDir: join(homedir(), ".vscodium", "extensions") },
];

const EXTENSION_ID = "anthropic.claude-code";

function extractVersion(dirName: string): number[] {
  const m = dirName.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])] : [0, 0, 0];
}

/** Compares x.y.z versions numerically; Claude Code folder names (`anthropic.claude-code-2.1.341-darwin-arm64`) work too. */
export function compareVersions(a: string, b: string): number {
  const va = extractVersion(a);
  const vb = extractVersion(b);
  return va[0] - vb[0] || va[1] - vb[1] || va[2] - vb[2];
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

/**
 * Writes `file` as a whole: the new content goes to a file next to it, which then takes its name.
 * A run that is stopped halfway (the update gate's, at logout) leaves the old file, never half a
 * bundle, and never half an original in a `.bak` that every later run would patch.
 */
function replaceFile(file: string, write: (tmp: string) => void): void {
  const tmp = `${file}.cce-tmp-${process.pid}`;
  try {
    write(tmp);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
const writeWhole = (file: string, content: string) => replaceFile(file, (tmp) => writeFileSync(tmp, content, "utf-8"));
const copyWhole = (from: string, to: string) => replaceFile(to, (tmp) => copyFileSync(from, tmp));

/** A Claude Code folder: `anthropic.claude-code-<version>`, from a VSIX, or with the platform (`-darwin-arm64`). */
export function isClaudeCodeFolder(name: string): boolean {
  return /^anthropic\.claude-code-\d+\.\d+\.\d+(?:-[a-z0-9]+)*$/i.test(name);
}

/**
 * The Claude Code folder an editor runs: the one its `extensions.json` names. A VSIX install
 * (the update gate's, or a rollback to an older version) leaves the other versions' folders on
 * disk without marking them obsolete, so the newest folder isn't necessarily the installed one.
 * An `extensions.json` that lists no Claude Code means it isn't installed: an uninstall removes the
 * entry and leaves the folder for VS Code to delete at its next start. Without a readable
 * `extensions.json`, or when the folder it names is gone, the newest folder `.obsolete` doesn't
 * list; a folder it lists is never taken.
 */
export function activeExtensionDir(extDir: string): string | undefined {
  if (!existsSync(extDir)) return undefined;
  const listed = readJson(join(extDir, "extensions.json"));
  if (Array.isArray(listed)) {
    const entries = listed.filter((entry) => String(entry?.identifier?.id ?? "").toLowerCase() === EXTENSION_ID);
    if (entries.length === 0) return undefined;
    for (const entry of entries) {
      const folder = entry.relativeLocation ?? basename(String(entry.location?.path ?? entry.location?.fsPath ?? ""));
      if (folder && existsSync(join(extDir, folder))) return join(extDir, folder);
    }
  }
  const obsolete = readJson(join(extDir, ".obsolete"));
  const listedObsolete = (f: string) => !!obsolete && typeof obsolete === "object" && !!(obsolete as Record<string, unknown>)[f];
  const pick = readdirSync(extDir).filter((f) => isClaudeCodeFolder(f) && !listedObsolete(f)).sort(compareVersions).at(-1);
  return pick ? join(extDir, pick) : undefined;
}

function findAllExtensionDirs(): { label: string; dir: string }[] {
  const results: { label: string; dir: string }[] = [];
  for (const { label, extDir } of EDITOR_CONFIGS) {
    const dir = activeExtensionDir(extDir);
    if (dir) results.push({ label, dir });
  }
  if (results.length === 0) {
    throw new Error(
      "Claude Code extension not found. Searched:\n" +
      EDITOR_CONFIGS.map((c) => `  ${c.extDir}`).join("\n")
    );
  }
  return results;
}

// Minified identifiers may contain `$` and `_` (esbuild emits names like `$ot`).
// `\w` does NOT match `$`, so every identifier capture must use [\w$].
const ID = "[\\w$]+";

// Escape a captured minified identifier for safe use inside a RegExp
// (a bare `$` would otherwise act as an end-of-input anchor).
function escRe(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Escape a captured identifier for use in a String.replace() replacement
// (`$` is special there too: `$&`, `$1`, `$$`, …).
function escRepl(v: string): string {
  return v.replace(/\$/g, "$$$$");
}

// ── Webview JS patches: sessions sidebar always open ──
function patchWebviewJs(code: string): { patched: string; count: number; outsideClicks: boolean; windowFocus: boolean; listGated?: boolean } {
  let patched = code;
  let count = 0;

  // Step 1: Find the CSS module var: VAR={overlay:"overlay_XXXXX",dropdown:"dropdown_XXXXX"}
  const cssModuleRe = /([\w$]+)=\{overlay:"(overlay_\w+)",dropdown:"(dropdown_\w+)"\}/;
  const cssModuleMatch = patched.match(cssModuleRe);

  if (!cssModuleMatch) {
    console.log("  Could not find sessions dropdown CSS module");
    return { patched, count, outsideClicks: true, windowFocus: true, listGated: undefined };
  }

  const cssVar = cssModuleMatch[1];
  const overlayClass = cssModuleMatch[2];
  const dropdownClass = cssModuleMatch[3];
  console.log(`  CSS module: ${cssVar} (overlay: ${overlayClass}, dropdown: ${dropdownClass})`);

  // Step 2: Find the function that references this CSS module
  const cssUseIdx = patched.indexOf(`${cssVar}.overlay`);
  if (cssUseIdx === -1) {
    console.log(`  Could not find ${cssVar}.overlay usage`);
    return { patched, count, outsideClicks: true, windowFocus: true, listGated: undefined };
  }

  // NOTE: the component name is minified and may start with `$` (e.g. `$ot` in
  // 2.1.229+, `sot` in 2.1.227). Must be [\w$]+ — `\w+` silently fails on `$ot`,
  // which skips steps 3-7 and leaves the sidebar styled but never rendered.
  const searchBack = patched.substring(Math.max(0, cssUseIdx - 3000), cssUseIdx);
  const allFuncMatches = [...searchBack.matchAll(/function\s+([\w$]+)\(\{isOpen:([\w$]+),/g)];
  if (allFuncMatches.length === 0) {
    console.log("  Could not find sessions dropdown function");
    return { patched, count, outsideClicks: true, windowFocus: true, listGated: undefined };
  }
  const funcMatch = allFuncMatches[allFuncMatches.length - 1];
  const funcName = funcMatch[1];
  const isOpenVar = funcMatch[2];
  console.log(`  Sessions function: ${funcName}, isOpen var: "${isOpenVar}"`);

  // Step 3: Remove the "if not open, return null" guard. Its shape depends on what the
  // minifier folded into the `if`. Up to 2.1.330 the effect before it was folded in:
  //   if(M(()=>{if(e)S.current()},[e]),!e)return null;
  // 2.1.331 calls a hook in between (`Ume(e)`, the focus to restore on Escape), so the
  // guard stands alone:
  //   M(()=>{if(e)S.current()},[e]);let R=Ume(e);if(!e)return null;
  // 2.1.339 declares the outside-click handler and its helpers (nested functions) before it:
  //   …;function P(F){…}function W(){…}function U(){…}if(!e)return null;function H(F){…}
  // Only the component's own statements count: the first closing bracket after the guard must
  // be the component body's `}` (one in a nested function closes that function first). Where
  // the body can't be bracket-matched, its prologue up to the first nested function is searched.
  const guardAnchor = `function ${funcName}({isOpen:${isOpenVar},`;
  const guardIdx = patched.indexOf(guardAnchor);
  const bodyIdx = guardIdx === -1 ? -1 : patched.indexOf("}){", guardIdx);
  const openEsc = escRe(isOpenVar);
  if (bodyIdx !== -1) {
    const bodyStart = bodyIdx + 3;
    const bodyClose = findClose(patched, bodyIdx + 2, 60000);
    const guardRe = new RegExp(`,!${openEsc}\\)return null;|(^|[;{}])if\\(!${openEsc}\\)return null;`, "g");
    let guard: RegExpMatchArray | undefined;
    if (bodyClose > 0) {
      for (const m of patched.substring(bodyStart, bodyClose).matchAll(guardRe)) {
        const end = bodyStart + m.index! + m[0].length;
        if (scanToClose(patched, end, bodyClose - end + 1) === bodyClose) { guard = m; break; }
      }
    } else {
      const nextFn = patched.indexOf("function ", bodyStart);
      const prologueEnd = Math.min(nextFn === -1 ? Infinity : nextFn, bodyStart + 1500);
      guard = patched.substring(bodyStart, prologueEnd).match(new RegExp(guardRe.source)) ?? undefined;
    }
    if (guard && guard.index !== undefined) {
      const absIdx = bodyStart + guard.index;
      const replacement = guard[0].startsWith(",")
        ? `,!0)/*patched:sessions-always-open*/void 0;`
        : `${guard[1]}/*patched:sessions-always-open*/`;
      patched = patched.substring(0, absIdx) + replacement + patched.substring(absIdx + guard[0].length);
      count++;
      console.log(`  Removed isOpen guard (anchored to ${funcName})`);
    } else {
      console.log(`  Warning: Found ${funcName} but no guard within it`);
    }
  } else {
    console.log(`  Warning: Could not find ${funcName} function`);
  }

  // Step 3b (2.1.333+): while open, the component tells the active session that its list is
  // open over the chat,
  //   re(()=>{if(e&&f)return f.historyOpen.value=!0,()=>void(f.historyOpen.value=!1)},[e,f])
  // and a permission prompt under an open list ignores answers given with the keyboard ("Key
  // ignored. History is open."). The panel is always open but never covers the chat, so it never
  // marks the list open. Same prologue as the guard (searched again: the guard edit moved text).
  const historyBody = patched.indexOf("}){", patched.indexOf(guardAnchor));
  if (patched.indexOf(guardAnchor) !== -1 && historyBody !== -1) {
    const from = historyBody + 3;
    const nextFn = patched.indexOf("function ", from);
    const prologue = patched.substring(from, Math.min(nextFn === -1 ? Infinity : nextFn, from + 1500));
    const history = prologue.match(new RegExp(`if\\(${escRe(isOpenVar)}&&([\\w$]+)\\)return \\1\\.historyOpen\\.value=!0,`));
    if (history && history.index !== undefined) {
      const at = from + history.index + "if(".length;
      patched = patched.substring(0, at) + "!1/*patched:history-not-open*/&&" + patched.substring(at);
      count++;
      console.log(`  The panel no longer marks the session list open over the chat (historyOpen)`);
    }
  }

  // Step 3c (2.1.339+): outside clicks no longer land on the backdrop (the overlay, step 4);
  // while open, the component listens on the whole document, in the capture phase:
  //   A(()=>{if(!e)return;let F=new window.AbortController;for(let Y of["pointerdown","mousedown","click"])document.addEventListener(Y,(K)=>B.current(K),{capture:!0,signal:F.signal});return()=>F.abort()},[e])
  // Its handler closes the dropdown, and on a mousedown outside buttons and fields it prevents
  // the default (no text selection in the chat) and moves the focus back to the message input.
  // The panel is always open, so that listener would take every click in the window: the
  // effect never adds it. Searched in the component's body only, and only this exact shape.
  let outsideClicks = true; // no listener left that would take the window's clicks
  const listenerBody = patched.indexOf("}){", patched.indexOf(guardAnchor));
  if (patched.indexOf(guardAnchor) !== -1 && listenerBody !== -1) {
    const from = listenerBody + 3;
    const close = findClose(patched, listenerBody + 2, 60000);
    const body = patched.substring(from, close > 0 ? close : from + 6000);
    const listenerRe = new RegExp(
      `if\\(!${openEsc}\\)return;(?=let ${ID}=new window\\.AbortController;for\\(let ${ID} of\\[(?:"[a-z]+",?)+\\]\\)document\\.addEventListener\\()`,
      "g",
    );
    const listeners = [...body.matchAll(listenerRe)];
    if (listeners.length === 1) {
      const at = from + listeners[0].index!;
      patched = patched.substring(0, at) + `if(/*patched:no-outside-click*/!0||!${isOpenVar})return;` + patched.substring(at + listeners[0][0].length);
      count++;
      console.log(`  The panel no longer catches clicks outside it (document listener left out)`);
    } else if (listeners.length > 1) {
      outsideClicks = false;
      console.log(`  Found ${listeners.length} outside-click listeners in ${funcName}, expected one — skipped`);
    } else if (/document\.addEventListener\(/.test(body) && /"(?:pointerdown|mousedown)"/.test(body) && /capture:!0/.test(body)) {
      // A capture listener for pointer presses in another shape: it would take the window's clicks.
      outsideClicks = false;
      console.log(`  ${funcName} listens for presses on the document in a shape this patch doesn't know`);
    }
  }

  // Step 3d (2.1.347+, the new look, where the dropdown can delete sessions): while open with
  // `onDeleteSession`, the dropdown puts the focus back in its search field whenever the window
  // gets the focus while nothing has it (the delete dialog closing):
  //   let F=e&&y!==void 0;L(()=>{if(!F)return;function G(){if(document.activeElement===document.body&&!Zr())W.current?.querySelector("input")?.focus()}return window.addEventListener("focus",G),()=>window.removeEventListener("focus",G)},[F])
  // The panel is always open, so every return to the window would land in the panel's search
  // field instead of the message box: the effect never adds the listener. Its condition must be
  // the open state or a `let` that starts with it; any other window focus listener left in the
  // component's body fails the check.
  let windowFocus = true; // no window focus listener left in the panel
  const focusOpen = patched.indexOf("}){", patched.indexOf(guardAnchor));
  if (patched.indexOf(guardAnchor) !== -1 && focusOpen !== -1) {
    const from = focusOpen + 3;
    const bodyOf = () => {
      const close = findClose(patched, focusOpen + 2, 60000);
      return patched.substring(from, close > 0 ? close : from + 6000);
    };
    const handler = `function (${ID})\\(\\)\\{(?:[^{}]|\\{[^{}]*\\})*\\}return window\\.addEventListener\\("focus",`;
    const body = bodyOf();
    const fromOpen = (v: string) => v === isOpenVar || new RegExp(`(?:let |,)${escRe(v)}=${openEsc}&&`).test(body);
    const refocus = [...body.matchAll(new RegExp(`if\\(!(${ID})\\)return;(?=${handler}\\2\\))`, "g"))].filter((m) => fromOpen(m[1]));
    for (const m of refocus.reverse()) {
      const at = from + m.index!;
      patched = patched.substring(0, at) + `if(/*patched:no-refocus*/!0||!${m[1]})return;` + patched.substring(at + m[0].length);
      count++;
    }
    if (refocus.length > 0) console.log(`  The panel no longer takes the focus when the window gets it (window focus listener left out)`);
    const left = bodyOf().replace(new RegExp(`if\\(/\\*patched:no-refocus\\*/!0\\|\\|!${ID}\\)return;${handler}\\1\\)`, "g"), "");
    if (left.includes('window.addEventListener("focus"')) {
      windowFocus = false;
      console.log(`  ${funcName} listens for the window's focus in a shape this patch doesn't know`);
    }
  }

  // Step 3e (2.1.354+, editor tabs): leaving the tab notes the text field that had the focus (any but
  // the message input), and window.focus(), which VS Code calls on the way back, gives it back:
  //   e.addEventListener("focusout",({target:a})=>{if(n=a instanceof HTMLElement&&!a.matches('[aria-label="Message input"]')&&a.matches(':read-write, …')?a:void 0,…
  //   e.focus=()=>{if(r(),t()&&e.document.activeElement===e.document.body)n?.focus({preventScroll:!0})}
  // Upstream's dropdown is closed by then; the panel's search field is always there, so coming back would
  // land in it instead of the message box. The panel's fields aren't noted (the chat's still are). A
  // window.focus() that gives the focus to a field noted in any other way fails the check.
  let noted = 0;
  patched = patched.replace(
    new RegExp(`(?<![\\w$.])(${ID})=(${ID}) instanceof HTMLElement&&(?=!\\2\\.matches\\((["'\`])\\[aria-label="Message input"\\]\\3\\)&&\\2\\.matches\\()`, "g"),
    (_m, field: string, target: string) => {
      noted++;
      return `${field}=${target} instanceof HTMLElement&&!${target}.closest(".${dropdownClass}")&&`;
    },
  );
  count += noted;
  if (noted > 0) console.log(`  Coming back to an editor tab no longer puts the focus in the panel`);
  const givesFocus = [...patched.matchAll(new RegExp(`(?<![\\w$])${ID}\\.focus=\\(\\)=>\\{`, "g"))].filter((m) => {
    const open = m.index! + m[0].length - 1;
    const close = findClose(patched, open, 4000);
    return patched.slice(open, close > 0 ? close : open + 400).includes(".focus(");
  }).length;
  if (givesFocus > noted) {
    windowFocus = false;
    console.log(`  window.focus() gives the focus to a field in a shape this patch doesn't know`);
  }

  // Step 4: Replace the overlay div (click-outside backdrop) with the resize handle.
  // The overlay sits exactly between the chat column and the panel in #root's flex
  // row, so its slot is where the drag handle belongs (behaviour: RESIZE_SCRIPT,
  // look: patchSessionsPanelCss).
  //
  // Supports BOTH element-creation forms:
  //   - classic:  X.default.createElement("div",{className:VAR.overlay,onMouseDown:...})
  //   - JSX runtime (2.1.186+):  b("div",{className:VAR.overlay,onMouseDown:...})
  //
  // We anchor on the contiguous, highly-specific `("div",{className:VAR.overlay`
  // and bracket-match the element from its opening paren. This can NEVER jump to an
  // unrelated element (the old code's `lastIndexOf("createElement")` matched a far-away
  // <input> in the JSX-runtime bundle and corrupted the render tree). If the element
  // can't be found, we skip — the CSS rule already hides `.overlay` with display:none.
  //
  // 2.1.339 renders the overlay only while a permission prompt waits behind the open
  // dropdown (`W()&&b("div",{className:VAR.overlay})`, a scrim now: outside clicks are a
  // document listener, step 3c). The handle must always be there, so the condition goes too.
  const overlayOpen = `("div",{className:${cssVar}.overlay`;
  const overlayOpenIdx = patched.indexOf(overlayOpen);
  if (overlayOpenIdx !== -1) {
    // Walk back over the element-creation helper identifier
    // ("b", or "Cg.default.createElement", etc.) to find the element start.
    let elemStart = overlayOpenIdx;
    while (elemStart > 0 && /[\w$.]/.test(patched[elemStart - 1])) elemStart--;
    // Bracket-match parens from the opening "(" to find the element end.
    let depth = 0;
    let end = overlayOpenIdx;
    for (let i = overlayOpenIdx; i < patched.length && i < overlayOpenIdx + 1500; i++) {
      if (patched[i] === "(") depth++;
      else if (patched[i] === ")") {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (depth === 0 && end > overlayOpenIdx) {
      const helper = patched.substring(elemStart, overlayOpenIdx);
      // `COND&&` right in front, where a list item or an argument starts: rendered only then.
      const cond = patched.substring(Math.max(0, elemStart - 80), elemStart).match(/(?<=[,\[(])!*[\w$.]+(?:\(\))?&&$/)?.[0] ?? "";
      const removed = patched.substring(elemStart - cond.length, end);
      patched =
        patched.substring(0, elemStart - cond.length) +
        `${helper}("div",{className:"cce-sash","aria-hidden":"true"})` +
        patched.substring(end);
      count++;
      console.log(`  Replaced overlay backdrop with resize handle: ${removed.substring(0, 80)}...`);
    } else {
      console.log("  Warning: could not bracket-match overlay element; skipped (CSS still hides it)");
    }
  } else {
    console.log("  Could not find overlay element to remove (CSS still hides it)");
  }

  // Step 5: Remove the fixed positioning style on dropdown
  const styleRe = new RegExp(`className:${escRe(cssVar)}\\.dropdown,style:${ID},`);
  if (styleRe.test(patched)) {
    patched = patched.replace(styleRe, `className:${escRepl(cssVar)}.dropdown,`);
    count++;
    console.log(`  Removed inline positioning style`);
  }

  // Escape any regex-special chars in the (minified) function name.
  const fnEsc = escRe(funcName);

  // Step 6: Force isOpen:!0 in the render call that mounts this component.
  // Anchors on `<funcName>,{isOpen:EXPR,onClose:` so it matches both forms:
  //   classic:      createElement(nQe,{isOpen:VAR,onClose:...)
  //   JSX runtime:  b(nQe,{isOpen:VAR,onClose:...)
  // EXPR starts with the dropdown's open state; 2.1.281 and later also close it while
  // the host is unresponsive (`isOpen:z&&!q`), so take everything up to `,onClose:`.
  // 2.1.339 mounts the component through an error boundary, `var qwt=ar(J2n)` (`ar(C)`
  // renders C, with the same props, inside a boundary that adds no element), so the
  // render call names the wrapper.
  const wrappers = [...patched.matchAll(new RegExp(`(?<![\\w$.])(${ID})=${ID}\\(${fnEsc}\\)[;,]`, "g"))].map((m) => m[1]);
  const mountEsc = `(?:${[funcName, ...wrappers].map(escRe).join("|")})`;
  if (wrappers.length > 0) console.log(`  Mounted through: ${wrappers.join(", ")}`);
  const renderRe = new RegExp(`(${mountEsc},\\{isOpen:)((${ID})[^,]*)(,onClose:)`);
  const renderMatch = patched.match(renderRe);
  if (renderMatch) {
    patched = patched.replace(renderRe, "$1!0$4");
    count++;
    console.log(`  Forced isOpen:!0 in render call (was: ${renderMatch[2]})`);

    // Step 6b: 2.1.309 builds the list only while the dropdown is open
    // (`localSessions:z?S.listedSessions():[]`), which leaves the panel empty: build
    // it unconditionally. Searched in the mount's own props, bracket-matched.
    const props = mountPropsRange(patched, mountEsc);
    const listAt = props ? topLevelKey(patched, props.open, props.close, "localSessions:") : -1;
    const gate = listAt === -1 ? null
      : patched.substring(listAt, props!.close).match(new RegExp(`^localSessions:${escRe(renderMatch[3])}\\?([^:]+):\\[\\]`));
    if (gate) {
      patched = patched.substring(0, listAt) + `localSessions:${gate[1]}` + patched.substring(listAt + gate[0].length);
      count++;
      console.log(`  Sessions list no longer built only while the dropdown is open`);
    }
  } else if (new RegExp(`${mountEsc},\\{isOpen:!0,onClose:`).test(patched)) {
    console.log(`  Already forced isOpen:!0 in render call`);
  } else {
    console.log(`  WARNING: could not force isOpen:!0 — sidebar will NOT appear`);
  }

  // Step 7: Make onClose a no-op to prevent closing (form-agnostic).
  const noopCloseRe = new RegExp(`(${mountEsc},\\{isOpen:!0,onClose:)\\(\\)=>[^,]+,`);
  if (noopCloseRe.test(patched)) {
    patched = patched.replace(noopCloseRe, "$1()=>{},");
    count++;
    console.log(`  Made onClose a no-op`);
  }

  return { patched, count, outsideClicks, windowFocus, listGated: sessionsListGated(patched, mountEsc) };
}

// ── Webview JS patches: drag-to-resize the sessions panel ──
// Appended to the bundle. Works purely by event delegation on the `.cce-sash`
// element that patchWebviewJs puts next to the panel, so it needs no anchors in
// the minified code. Like a VS Code sash: drag to resize, double-click to reset.
// The width lives in a CSS variable on <html> (read by patchWebviewCss's panel
// rule) and in the webview's localStorage, so it survives reloads.
function appendResizeScript(code: string, dropdownClass: string): { patched: string; count: number } {
  const script = `
;/* cce-patch: drag-to-resize the sessions panel */(()=>{try{
var KEY="cce-sessions-width",PANEL=${JSON.stringify(dropdownClass)},MIN=160,CHAT_MIN=300,
html=document.documentElement,drag=null,
setWidth=function(w){html.style.setProperty("--cce-sessions-w",w+"px")},
sashOf=function(t){return t instanceof Element?t.closest(".cce-sash"):null};
try{var saved=parseInt(localStorage.getItem(KEY)||"",10);if(saved>0)setWidth(saved)}catch(e){}
addEventListener("pointerdown",function(e){
  var sash=sashOf(e.target),panel=sash&&sash.nextElementSibling;
  if(!sash||e.button!==0||!panel||!panel.classList.contains(PANEL))return;
  e.preventDefault();
  var r=panel.getBoundingClientRect();
  drag={sash:sash,right:r.right,grab:r.right-e.clientX-r.width,max:sash.parentElement.clientWidth-CHAT_MIN,width:0};
  try{sash.setPointerCapture(e.pointerId)}catch(_){}
  sash.classList.add("cce-sash-active");html.classList.add("cce-resizing");
},true);
addEventListener("pointermove",function(e){
  if(!drag)return;
  drag.width=Math.round(Math.max(MIN,Math.min(drag.right-e.clientX-drag.grab,drag.max)));
  setWidth(drag.width);
},true);
var endDrag=function(){
  if(!drag)return;
  drag.sash.classList.remove("cce-sash-active");html.classList.remove("cce-resizing");
  if(drag.width)try{localStorage.setItem(KEY,String(drag.width))}catch(_){}
  drag=null;
};
addEventListener("pointerup",endDrag,true);addEventListener("pointercancel",endDrag,true);
addEventListener("dblclick",function(e){
  if(!sashOf(e.target))return;
  html.style.removeProperty("--cce-sessions-w");
  try{localStorage.removeItem(KEY)}catch(_){}
},true);
}catch(e){}})();
`;
  console.log("  Appended panel resize script");
  return { patched: code + script, count: 1 };
}

// ── Webview JS patches: session status dots ──
export function patchSessionStatusDots(code: string, log: (line: string) => void = console.log): { patched: string; count: number } {
  // All or nothing: the status code goes in only together with the dot that shows it.
  const unchanged = { patched: code, count: 0 };

  // Step 1: Find the session item CSS module variable
  // Pattern: VAR={...sessionItem:"sessionItem_XXXXX"...}
  const cssRe = /([\w$]+)=\{[^}]*sessionItem:"(sessionItem_\w+)"/;
  const cssMatch = code.match(cssRe);
  if (!cssMatch) {
    log("  Could not find session item CSS module");
    return unchanged;
  }
  const cssVar = cssMatch[1];
  log(`  Session CSS module: ${cssVar}`);

  // Step 2: Find the session item render function: the innermost component around the row's
  // button (the element with the `sessionItem` class) whose props destructure both `session` and
  // `isActive`. Everything is bracket-matched, from the button outwards: the signature keeps
  // growing (2.1.280 inserted `id:Z`, 2.1.341 `index`/`refs`/`actions`), the component may be
  // wrapped in `forwardRef(...)`, `memo(...)` (2.1.341) or a minified alias, and the minified
  // names (`J`, `X`) are reused by other `function({session:J,...` components in the bundle.
  const row = findSessionRow(code, cssVar);
  if (!row) {
    log("  Could not find session item render function");
    return unchanged;
  }
  const { button: btnClassIdx, bodyOpen, bodyClose, sessionVar, isActiveVar } = row;
  log(`  Session item vars: session=${sessionVar}, isActive=${isActiveVar}`);

  // Step 3: Inject status computation at the beginning of the function body,
  // right after the signals hook call (`W5();`) so the signal reads below are
  // tracked and the row re-renders whenever a session's state changes. (2.1.341 memo's the
  // row: the signal reads still re-render it, as do new props such as `isActive`.)
  const hookMatch = code.substring(bodyOpen + 1, bodyOpen + 41).match(/^[\w$]+\(\);/);
  if (!hookMatch) {
    log("  Could not find function body opening");
    return unchanged;
  }
  const insertIdx = bodyOpen + 1 + hookMatch[0].length;

  // Status per session row. Mirrors how the extension itself reports a session's
  // state to the host (pending permissionRequests → "waiting_input", busy or
  // background tasks → "running"), and merges the host's cross-panel feed on
  // `session.context.comms` so sessions open in other tabs, other windows or a
  // terminal are coloured too:
  //   sessionStates          state each chat panel reports for its session
  //   liveElsewhereSessions  sessions held by other processes, with activity
  //   unreadSessionKeys      persisted "finished while not viewed" marks
  // Remote (web) sessions use remoteStatus. `pendingInput` is only ever set from
  // host state (Session Manager view), never in a chat panel — so it can't be the
  // sole waiting signal, and waiting must win over busy (a prompt keeps busy on).
  //
  //   waiting → orange   running → blue
  //   done    → green: host unread mark, or this panel saw it working and it
  //             finished while another session was being viewed
  //   seen    → gray: everything else, including the session being viewed
  //
  // Only work observed in *this* webview is tracked locally: other tabs, and the
  // Session Manager (whose busy flags are host-fed), defer to the host's mark.
  // Every read is guarded — a throw here would take down the whole sessions list.
  const statusFn = [
    `function(s,active){try{`,
    `var arr=(v)=>Array.isArray(v)?v:[],c=s.context?.comms,id=s.sessionId?.value,`,
    `remote=s.isRemote?.value===!0,key=id&&(remote?"remote:"+id:id),`,
    `from=s.teleportedFromSessionId?.value,keys=arr(c?.unreadSessionKeys?.value),`,
    `host=id?arr(c?.sessionStates?.value).find((x)=>x?.sessionId===id)?.state:void 0,`,
    `away=id&&!remote?arr(c?.liveElsewhereSessions?.value).find((x)=>x?.sessionId===id)?.activity:void 0,`,
    `rs=remote?s.remoteStatus?.value:void 0,`,
    `perms=(s.permissionRequests?.value?.length??0)>0,busy=s.busy?.value===!0,`,
    `bg=(s.backgroundTaskIds?.value?.size??0)>0,`,
    `waiting=perms||s.pendingInput?.value===!0||host==="waiting_input"||away==="waiting"||rs==="requires_action",`,
    `running=busy||bg||host==="running"||away==="running"||rs==="running",`,
    `unread=!!key&&keys.includes(key)||!!from&&keys.includes("remote:"+from),`,
    `W=window.__cceWorked??=new Set,U=window.__cceUnseen??=new Set,t=id||s;`,
    `if(waiting||running){if((busy||bg||perms)&&!window.IS_SESSION_LIST_ONLY)W.add(t);`,
    `U.delete(t);return waiting?"waiting":"running"}`,
    `if(active){W.delete(t);U.delete(t);return"seen"}`,
    `if(W.delete(t))U.add(t);`,
    `return unread||U.has(t)?"done":"seen"`,
    `}catch{return"seen"}}`,
  ].join("");
  const statusCode =
    `/*cce-status:begin*/window.__cceStatus=window.__cceStatus||${statusFn};/*cce-status:end*/` +
    `var __cceSt=window.__cceStatus(${sessionVar},${isActiveVar});`;

  // Step 4: Find where the dot element goes: first among the session item button's children.
  // The button's props object is bracket-matched (2.1.341 wrote its handlers inline, which put
  // its `children:[` some 800 characters after the class), and only a key of that object
  // counts, not one inside a prop's value. Two render forms are supported:
  //   JSX runtime (2.1.186+):  E("button",{...,children:[ <children> ]})
  //                            → insert the dot as first element inside `children:[`
  //   classic:                 X.default.createElement("button",{...}, <children>)
  //                            → insert the dot right after the props object `},`
  const button = buttonProps(code, bodyOpen, btnClassIdx);
  if (!button) {
    log("  Could not find the session item button's props");
    return unchanged;
  }
  const dotProps = `{className:"cce-status-dot","data-status":__cceSt}`;
  let dotAt: number;
  let dotElement: string;
  let dotLog: string;
  const children = topLevelKey(code, button.open, button.close, "children:[");
  if (children !== -1) {
    // JSX runtime form — insert as first element of the children array, with the single-element
    // jsx helper (e.g. "b") the children use, else the button's own (jsx and jsxs are one function
    // in React's production runtime).
    dotAt = children + "children:[".length;
    const childrenClose = findClose(code, dotAt - 1, button.close - dotAt + 2);
    const jsxHelper =
      code.substring(dotAt, childrenClose === -1 ? dotAt : childrenClose).match(/(?<![\w$.])([\w$]+)\("(?:span|div)",/)?.[1] ??
      (/^[\w$]+$/.test(button.callee) ? button.callee : undefined);
    if (!jsxHelper) {
      log("  Could not determine jsx helper for status dot");
      return unchanged;
    }
    dotElement = `${jsxHelper}("span",${dotProps}),`;
    dotLog = `  Injected status dot element (jsx form, helper: ${jsxHelper})`;
  } else if (button.callee.endsWith(".createElement") && code[button.close + 1] === ",") {
    // Classic createElement form — insert right after the props object.
    dotAt = button.close + 2;
    dotElement = `${button.callee}("span",${dotProps}),`;
    dotLog = `  Injected status dot element (createElement form, React: ${button.callee})`;
  } else {
    log("  Could not find children insertion point for status dot");
    return unchanged;
  }
  if (dotAt > bodyClose) {
    log("  Could not find children insertion point for status dot");
    return unchanged;
  }

  log(`  Injected status tracking code`);
  log(dotLog);
  const patched =
    code.substring(0, insertIdx) + statusCode + code.substring(insertIdx, dotAt) + dotElement + code.substring(dotAt);
  return { patched, count: 2 };
}

/**
 * The sessions list's row component around the button with the `sessionItem` class: the innermost
 * `function({session:…,isActive:…}…){…}` whose body holds it. `button` is the index of the
 * button's `className:` key, `bodyOpen`/`bodyClose` those of the body's braces.
 */
function findSessionRow(code: string, cssVar: string) {
  const anchor = `className:\`\${${cssVar}.sessionItem}`;
  // Components are a few KB; the row's signature sat 1.3 KB before its button in 2.1.341.
  const reach = 100_000;
  for (let at = code.indexOf(anchor); at !== -1; at = code.indexOf(anchor, at + 1)) {
    for (let fn = code.lastIndexOf("function({session:", at); fn !== -1 && at - fn < reach; fn = code.lastIndexOf("function({session:", fn - 1)) {
      const paramsOpen = fn + "function".length;
      const paramsClose = findClose(code, paramsOpen, 5000);
      if (paramsClose === -1 || code[paramsClose + 1] !== "{") continue;
      const bodyOpen = paramsClose + 1;
      const bodyClose = findClose(code, bodyOpen, reach + 50_000);
      if (bodyClose === -1 || bodyClose < at) continue; // a component before the row, not around it
      const params = code.substring(paramsOpen, paramsClose + 1);
      const sessionVar = params.match(/^\(\{session:([\w$]+)/)?.[1];
      const isActiveVar = params.match(/[{,]isActive:([\w$]+)/)?.[1];
      if (sessionVar && isActiveVar) return { fn, button: at, bodyOpen, bodyClose, sessionVar, isActiveVar };
      break; // the innermost component around the button isn't the row: try the next button
    }
  }
  return undefined;
}

/**
 * The name the session row component is bound to (`Rw` in `var Rw=Mm(function({session:…`) and
 * the call that makes its button (`E` in `E("button",{…})`, or `X.createElement`), for the update
 * gate's render test. Undefined when the row isn't found or isn't bound that way.
 */
export function sessionRowNames(code: string): { binding: string; jsx: string } | undefined {
  const cssVar = code.match(/([\w$]+)=\{[^}]*sessionItem:"sessionItem_\w+"/)?.[1];
  const row = cssVar ? findSessionRow(code, cssVar) : undefined;
  if (!row) return undefined;
  const binding = code.substring(Math.max(0, row.fn - 80), row.fn).match(/(?<![\w$.])([\w$]+)=(?:[\w$.]+\()+$/)?.[1];
  const jsx = buttonProps(code, row.bodyOpen, row.button)?.callee;
  return binding && jsx ? { binding, jsx } : undefined;
}

/** The props object of the panel's forced mount (`<mount>,{isOpen:!0,onClose:…}`), bracket-matched. */
function mountPropsRange(code: string, mountEsc: string): { open: number; close: number } | undefined {
  for (const m of code.matchAll(new RegExp(`(?<![\\w$.])${mountEsc},\\{isOpen:!0,onClose:`, "g"))) {
    const open = m.index! + m[0].indexOf("{isOpen");
    const close = findClose(code, open, 200_000);
    if (close !== -1) return { open, close };
  }
  return undefined;
}

/**
 * Whether the forced mount still builds the sessions list only while the dropdown is open
 * (`localSessions:z?…:[]`, 2.1.309), looked up as the props object's own key: a value that is
 * conditional at its top level, in any form (`z&&!q?…:[]`, `!z?[]:…`, `z?…:EMPTY`, `z&&…`).
 * Only a plain list passes; a condition that isn't a gate holds a version for a look, where a
 * gate taken for none would install an empty panel. Undefined when there is no forced mount or
 * no such key (renamed: nobody knows), so the verify line fails rather than passes.
 */
export function sessionsListGated(code: string, mountEsc: string): boolean | undefined {
  const props = mountPropsRange(code, mountEsc);
  if (!props) return undefined;
  const at = topLevelKey(code, props.open, props.close, "localSessions:");
  if (at === -1) return undefined;
  const from = at + "localSessions:".length;
  const end = scanToClose(code, from, props.close - from + 1, true);
  if (end === -1) return undefined;
  return topLevelCondition(code.substring(from, end));
}

/**
 * Whether an expression is conditional at its top level: a `?:` (not `?.` or `??`) or a `&&`.
 * Nested brackets and strings are skipped (a template whole). `a?.5:1` is a condition.
 */
export function topLevelCondition(expr: string): boolean {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < expr.length && expr[i] !== c; i++) if (expr[i] === "\\") i++;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === "?") {
      const next = expr[i + 1];
      if (next === "?" || expr[i - 1] === "?") continue;
      if (next === "." && !/\d/.test(expr[i + 2] ?? "")) continue;
      return true;
    } else if (depth === 0 && c === "&" && expr[i + 1] === "&") return true;
  }
  return false;
}

/**
 * The props object of the `…("button",{…})` call whose own key is the `className:` at `classAt`
 * (searched after `from`): its braces and the callee (`E`, or `X.default.createElement`).
 */
function buttonProps(code: string, from: number, classAt: number) {
  const callRe = /([\w$]+(?:\.[\w$]+)*)\("button",\{/g;
  callRe.lastIndex = from;
  let call: RegExpExecArray | undefined;
  for (let m = callRe.exec(code); m && m.index < classAt; m = callRe.exec(code)) call = m;
  if (!call) return undefined;
  const open = call.index + call[0].length - 1;
  const close = findClose(code, open, 200_000);
  if (close < classAt || scanToClose(code, classAt, close - classAt + 1) !== close) return undefined;
  return { open, close, callee: call[1] };
}

/** The index of `key` (such as `children:[`) where it starts a key of the object `open`…`close` itself; -1 if none does. */
function topLevelKey(code: string, open: number, close: number, key: string): number {
  for (let at = code.indexOf(key, open + 1); at !== -1 && at < close; at = code.indexOf(key, at + 1)) {
    if ((code[at - 1] === "," || code[at - 1] === "{") && scanToClose(code, at, close - at + 1) === close) return at;
  }
  return -1;
}

// ── Webview CSS patches: sessions sidebar layout ──
// The panel's width: the dragged one (appendResizeScript) or the original 20% / 200–350px default.
const PANEL_WIDTH = "var(--cce-sessions-w,clamp(200px,20%,350px))";
// The panel's divider: a VS Code side view's border.
const PANEL_BORDER = "1px solid var(--vscode-sideBar-border,var(--vscode-panel-border,var(--app-menu-border)))";

/**
 * The app layout's CSS module: its `body` (match group 4) holds the chat's `content` (group 5) and
 * the sessions panel, side by side once patched. The update gate's smoke test looks for the same body.
 */
export const APP_LAYOUT_RE = /([\w$]+)=\{root:"(root_\w+)",editorMode:"(editorMode_\w+)",body:"(body_\w+)",content:"(content_\w+)",sessionBody:"(sessionBody_\w+)"/;

function patchWebviewCss(css: string, jsCode: string): { patched: string; count: number; missing: string[] } {
  let patched = css;
  let count = 0;
  // The rules this stylesheet lacked: each one leaves the panel half a sidebar.
  const missing: string[] = [];

  const cssModuleRe = /([\w$]+)=\{overlay:"(overlay_\w+)",dropdown:"(dropdown_\w+)"\}/;
  const cssModuleMatch = jsCode.match(cssModuleRe);

  if (!cssModuleMatch) {
    console.log("  Could not find dropdown CSS classes from JS");
    return { patched, count, missing: ["dropdown CSS classes"] };
  }

  const overlayClass = cssModuleMatch[2];
  const dropdownClass = cssModuleMatch[3];

  // Restyle dropdown from floating popover to persistent sidebar
  const dropdownRe = new RegExp(`\\.${dropdownClass}\\{[^}]+\\}`);
  const dropdownMatch = patched.match(dropdownRe);
  if (dropdownMatch) {
    patched = patched.replace(
      dropdownMatch[0],
      `.${dropdownClass}{` +
        "position:relative !important;" +
        "box-sizing:border-box;" +
        // A VS Code side view rather than a popup menu: sidebar background and border.
        "background:var(--vscode-sideBar-background,var(--app-menu-background));" +
        `border-left:${PANEL_BORDER};` +
        "border-radius:0;" +
        "display:flex;" +
        "z-index:1;" +
        "outline:none;" +
        "flex-direction:column;" +
        // Dragged width (set by the resize script) or the original 20% / 200–350px
        // default; the chat always keeps at least 300px.
        `width:${PANEL_WIDTH};` +
        "min-width:160px;" +
        "max-width:max(160px,calc(100% - 300px));" +
        "max-height:none !important;" +
        "height:100% !important;" +
        "box-shadow:none;" +
        "flex-shrink:0;" +
        "overflow-y:auto;" +
        "inset:auto !important;" +
      "}"
    );
    count++;
    console.log(`  Restyled .${dropdownClass} as sidebar`);
  } else {
    missing.push("dropdown rule");
    console.log(`  Could not find the .${dropdownClass} rule`);
  }

  // Hide overlay
  const overlayRe = new RegExp(`\\.${overlayClass}\\{[^}]+\\}`);
  const overlayMatch = patched.match(overlayRe);
  if (overlayMatch) {
    patched = patched.replace(
      overlayMatch[0],
      `.${overlayClass}{display:none !important}`
    );
    count++;
    console.log(`  Hidden .${overlayClass}`);
  } else {
    missing.push("overlay rule");
    console.log(`  Could not find the .${overlayClass} rule`);
  }

  // Find the main app layout classes from JS
  const appCssMatch = jsCode.match(APP_LAYOUT_RE);

  if (appCssMatch) {
    const bodyClass = appCssMatch[4];
    const contentClass = appCssMatch[5];

    // Make body a horizontal flex container
    const bodyRe = new RegExp(`\\.${bodyClass}\\{[^}]+\\}`);
    const bodyMatch = patched.match(bodyRe);
    if (bodyMatch) {
      patched = patched.replace(
        bodyMatch[0],
        `.${bodyClass}{display:flex;overflow:hidden;flex:1;flex-direction:row !important}`
      );
      count++;
      console.log(`  Made .${bodyClass} horizontal flex`);
    } else {
      patched += `\n.${bodyClass}{display:flex;overflow:hidden;flex:1;flex-direction:row !important}`;
      count++;
      console.log(`  Added .${bodyClass} horizontal flex rule`);
    }

    // Make content fill remaining space
    const contentRe = new RegExp(`\\.${contentClass}\\{[^}]+\\}`);
    const contentMatch = patched.match(contentRe);
    if (contentMatch) {
      const newContent = contentMatch[0].replace("}", ";flex:1 1 0% !important;min-width:0 !important;}");
      patched = patched.replace(contentMatch[0], newContent);
      count++;
      console.log(`  Made .${contentClass} fill remaining space`);
    } else {
      missing.push("chat content rule");
      console.log(`  Could not find the .${contentClass} rule`);
    }
  } else {
    missing.push("app layout classes");
    console.log("  Could not find main app CSS classes");
  }

  return { patched, count, missing };
}

// ── Webview CSS patches: sessions panel look + resize handle ──
// The default look (index.css) makes the panel read like a native VS Code view (the Explorer and the
// workbench tab strips are the reference), using only VS Code theme tokens so it follows any theme.
// The new look (newLook.css) keeps its own sessions card instead, docked by patchNewLookPanelCss: its
// tabs with the underline, the flat search field, its rows, group headers and counts. Only what a
// docked panel needs goes on top there: the tab row and the search field stacked at every width (the
// card puts them side by side from 20.4em on, too tight with the Connection tab as a third), room on
// the rows' left for the status dot (before the name, as in the default look and the new look's
// Sessions view), and the strong ink on the name of a session that's done or waiting, as the new
// look's own dots give it. Everything else is scoped to the panel this patch adds: the standalone
// Session Manager view renders the same list and keeps its upstream look.
function patchSessionsPanelCss(css: string, jsCode: string, newLook = false): { patched: string; count: number; skipped: string[] } {
  const dropdown = jsCode.match(/dropdown:"(dropdown_\w+)"/)?.[1];
  const listModule = jsCode.match(/[\w$]+=\{[^}]*sessionItem:"sessionItem_\w+"[^}]*\}/)?.[0];
  if (!dropdown || !listModule) {
    console.log("  Could not find the panel or sessions list CSS classes");
    return { patched: css, count: 0, skipped: [] };
  }
  const listClass = (k: string) => listModule.match(new RegExp(`\\b${k}:"(${k}_\\w+)"`))?.[1];
  const P = `.${dropdown}`;
  // [selector, declarations]; `{name}` is that sessions-list class, `{name?}` one that came after
  // EVERY_CLASS_SINCE: without it the rule is left out, and nothing counts as skipped.
  const rules: [string, string][] = [
    // Resize handle: a VS Code sash — 4px grab area over the divider, the theme's
    // highlight after a short hover (as in VS Code) and while dragging.
    [".cce-sash", "position:relative;flex:0 0 0;width:0;z-index:5"],
    [".cce-sash::before", 'content:"";position:absolute;top:0;bottom:0;left:-2px;width:4px;cursor:ew-resize;background:transparent;transition:background-color .1s ease-out'],
    [".cce-sash:hover::before", "background:var(--vscode-sash-hoverBorder,var(--vscode-focusBorder));transition-delay:.3s"],
    [".cce-sash.cce-sash-active::before", "background:var(--vscode-sash-hoverBorder,var(--vscode-focusBorder));transition-delay:0s"],
    ["html.cce-resizing,html.cce-resizing *", "cursor:ew-resize !important;user-select:none !important"],
    ...(newLook ? newLookPanelRules(P) : vsCodeLookRules(P)),
  ];
  let out = `\n/* cce-patch: sessions panel — ${newLook ? "the new look's card, docked" : "VS Code look"} + resize handle */`;
  const skipped: string[] = [];
  for (const [template, declarations] of rules) {
    const missing = [...template.matchAll(/\{(\w+)(\??)\}/g)].filter((m) => !listClass(m[1]));
    if (missing.length > 0) { skipped.push(...missing.filter((m) => m[2] === "").map((m) => m[1])); continue; }
    out += `\n${template.replace(/\{(\w+)\??\}/g, (_m, k) => listClass(k)!)}{${declarations}}`;
  }
  console.log(
    `  Added ${newLook ? "the new look's" : "VS Code"} panel look + resize handle CSS` +
    (skipped.length ? ` (skipped rules for missing classes: ${[...new Set(skipped)].join(", ")})` : "")
  );
  return { patched: css + out, count: 1, skipped: [...new Set(skipped)] };
}

/** The default look's panel: a VS Code view. `P` is the panel's class; `{name}` a sessions-list class. */
function vsCodeLookRules(P: string): [string, string][] {
  const titleLine = "border-bottom:1px solid var(--app-primary-border-color,var(--vscode-panel-border))";
  return [
    // Workbench font instead of the chat font.
    [`${P} .{root}`, "font-family:var(--vscode-font-family);font-size:var(--vscode-font-size,13px)"],
    // Local / Web: a workbench tab strip. The row mirrors the chat header's box
    // (6px padding, 28px controls, 1px bottom line) so both read as one title bar.
    [`${P} .{root}>.{segmented}`, `background:none;border-radius:0;gap:4px;padding:6px 8px;align-items:center;${titleLine}`],
    [`${P} .{tab}`, "flex:0 0 auto;height:28px;box-sizing:border-box;gap:0;padding:0 10px;border-radius:4px;font-size:inherit;color:var(--vscode-descriptionForeground)"],
    [`${P} .{tab}:hover`, "color:var(--vscode-foreground)"],
    [`${P} .{tab}.{tabActive}`, "background:var(--vscode-list-inactiveSelectionBackground,var(--vscode-toolbar-hoverBackground));color:var(--vscode-foreground);box-shadow:none"],
    [`${P} .{tabIcon}`, "display:none"],
    // Search: a standard VS Code input. Without the tabs (API-key login) the search
    // row comes first, so it carries the title-bar line instead.
    [`${P} .{searchRow}`, "padding:6px 8px"],
    [`${P} .{root}>.{searchRow}:first-child`, `min-height:41px;box-sizing:border-box;${titleLine}`],
    [`${P} .{searchIcon}`, "left:8px"],
    [`${P} .{searchInput}`, "height:26px;box-sizing:border-box;margin:0;padding:3px 8px 3px 28px;border:1px solid var(--vscode-input-border,transparent);border-radius:4px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);font:inherit"],
    [`${P} .{searchInput}:focus`, "outline:1px solid var(--vscode-focusBorder);outline-offset:-1px;border-color:transparent"],
    [`${P} .{searchInput}::placeholder`, "color:var(--vscode-input-placeholderForeground);opacity:1"],
    // Sessions: Explorer-style rows — no gaps, regular weight, selection highlight —
    // at 28px, a little roomier than the Explorer's 22px.
    [`${P} .{content}`, "padding:0 6px 6px"],
    [`${P} .{sessionsList}`, "gap:0"],
    [`${P} .{sessionItem}`, "height:28px;gap:6px;padding:0 8px;border-radius:4px"],
    [`${P} .{sessionItem}.{active}`, "background:var(--vscode-list-inactiveSelectionBackground,var(--app-list-active-background));color:var(--vscode-list-inactiveSelectionForeground,var(--vscode-foreground))"],
    [`${P} .{sessionItem}.{active} .{sessionName}`, "font-weight:400;color:inherit"],
    [`${P} .{sessionItem}:focus-visible`, "outline:1px solid var(--vscode-list-focusOutline,var(--vscode-focusBorder));outline-offset:-1px"],
    [`${P} .{actionButton}`, "padding:1px"],
    [`${P} .{actionIcon}`, "width:16px;height:16px"],
    // Group headers (your groups, "Ungrouped", "Archived sessions"): tree folder rows,
    // with VS Code's count badge.
    [`${P} .{groupHeader}`, "height:28px;margin-top:0;gap:4px;padding:0 8px 0 4px;border-radius:4px"],
    [`${P} .{groupChevron}`, "width:16px;height:16px;color:var(--vscode-icon-foreground,var(--vscode-foreground))"],
    [`${P} .{groupName}`, "font-size:inherit;font-weight:400;color:var(--vscode-foreground)"],
    [`${P} .{groupCount}`, "box-sizing:border-box;min-width:18px;height:18px;padding:0 5px;border-radius:11px;font-size:11px;line-height:18px;text-align:center;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)"],
    // The rows under a header are its children, indented to where the header's name starts
    // (4px padding + 16px chevron + 4px gap). 2.1.330 indents them upstream
    // (`.groupHeader~.sessionItem`), which the row rule above would cancel in the panel.
    [`${P} .{groupHeader}~.{sessionItem}`, "padding-left:24px"],
  ];
}

/**
 * The new look's panel: its card, docked. `P` is the panel's class; `{name}` a sessions-list class. The
 * card's rules these answer, all on the new look's class names (merged into the list's at runtime):
 *   [data-look=new] .dropdown_X .list_X{display:grid;grid-template:auto auto minmax(0,1fr)/auto minmax(0,1fr)}
 *   @container (width<20.4em) [data-look=new] .dropdown_X .segmented_X,… .searchRow_X{grid-column:1/-1}   (0,3,0)
 *   [data-look=new] .dropdown_X .content_X .sessionItem_X{padding-left:8px}                                (0,4,0)
 *   [data-look=new] .sessionItem_X:not(.active_X) .sessionName_X{color:var(--app-ink-read)}                 (0,4,0)
 * Two panel classes make (0,4,0), later in the file.
 *
 * The status dot stays on the left, before the name, as in the default look (the card puts its own at the
 * row's end). It takes the gutter the Sessions view gives its dots (NEW_LOOK_DOT_RULES' margins, which
 * with the row's 8px gap take no room), so the rows make room for the mark: `--mark + 14px` puts the
 * dot's centre in the column of the group headers' chevrons (`8px + --mark/2`: the card centres them in
 * a mark-wide slot) and every name where the group names start (`8px + --mark + 6px` gap): the dot takes
 * no room of its own.
 */
function newLookPanelRules(P: string): [string, string][] {
  const P2 = P.repeat(2);
  return [
    [`${P2} .{root}>.{segmented},${P2} .{root}>.{searchRow}`, "grid-column:1/-1"],
    // The search icon in line with the dots and chevrons, its text with the names, as in the narrow card.
    [`${P2} .{root}>.{searchRow}`, "--indent:8px"],
    [`${P2} .{content} .{sessionItem}`, "padding-left:calc(var(--mark,14px) + 14px)"],
    // 2.1.354+: the note under the archived sessions (when Claude Code deletes them) starts with the names.
    [`${P2} .{retentionNote?}`, "padding-left:calc(var(--mark,14px) + 14px)"],
    [`[data-look=new] .cce-status-dot:is([data-status="done"],[data-status="waiting"])~.{sessionName}`, "color:var(--app-ink-strong)"],
  ];
}

// ── Webview CSS patches: the new look's sessions card docked as the panel (newLook.css) ──
// The new look (2.1.333+) styles the dropdown as a floating card, on classes of its own that are
// merged into the dropdown's: `[data-look=new] .dropdown_X{margin-top:4px;border:…;
// background-image:…;box-shadow:…;animation-name:appear_X;width:min(400px,…);right:8px!important}`
// (`[data-standing-bars]` too: right:12px!important), and it caps the list at the card's height
// (`[data-look=new] .dropdown_X .content_X{max-height:calc(…)}`). Those outrank patchWebviewCss's
// single-class panel rule: the `right` offset pushes the panel over the chat, the shadow and the
// card width stay, dragging stops resizing it, and the list ends halfway down. These rules repeat
// the panel's class (0,4,0), so they win without the new look's class names. The panel sits on the
// chat's own ground (`--app-primary-background`: the sidebar's or the editor's), set off by the new
// look's hairline, the line between its tabs, search field and rows; inside it, the card's own look
// stays (patchSessionsPanelCss only stacks its header and places the status dot).
// The divider between the chat and the panel in the new look.
const NEW_LOOK_PANEL_BORDER = "1px solid var(--app-hairline)";

function patchNewLookPanelCss(css: string, jsCode: string): { patched: string; count: number; skipped: string[] } {
  const dropdown = jsCode.match(/dropdown:"(dropdown_\w+)"/)?.[1];
  const listModule = jsCode.match(/[\w$]+=\{[^}]*sessionItem:"sessionItem_\w+"[^}]*\}/)?.[0];
  const content = listModule?.match(/\bcontent:"(content_\w+)"/)?.[1];
  if (!dropdown || !content) {
    console.log("  Could not find the panel or sessions list CSS classes");
    return { patched: css, count: 0, skipped: [] };
  }
  const P = `.${dropdown}`.repeat(4);
  const rules =
    "\n/* cce-patch: the new look's sessions card as the side panel */" +
    `\n${P}{inset:auto !important;margin:0;border:0;border-left:${NEW_LOOK_PANEL_BORDER};border-radius:0;` +
    `background:var(--app-primary-background);background-image:none;box-shadow:none;animation:none;width:${PANEL_WIDTH}}` +
    `\n${P} .${content}{max-height:none}`;
  console.log("  Docked the new look's sessions card as the panel");
  return { patched: css + rules, count: 1, skipped: [] };
}

// ── Webview CSS patches: session status dots ──
// The new look (newLook.css) has dots of its own (`[data-status-dot]`, which ours hides), and ours take
// their marks there: the chat font's dot size (`--dot`, on the card and the Session Manager view) in
// the row's gutter, as the Session Manager view has it (the panel's rows make room for it:
// patchSessionsPanelCss), three working dots while running, the waiting colour with its halo, and the
// unread colour (the spinner's) once done. Once seen it keeps the default look's gray, where the new look
// shows nothing for an idle session: every row has its dot, the inactive ones included.
const NEW_LOOK_DOT_RULES = [
  "[data-look=new] .cce-status-dot{width:var(--dot,8px);height:var(--dot,8px);" +
    "margin-inline:calc((var(--mark,14px) + var(--dot,8px))/-2 - 6px) calc((var(--mark,14px) - var(--dot,8px))/2 - 2px);transition:none}",
  '[data-look=new] .cce-status-dot[data-status="running"]{background:var(--app-working-mark);mask:var(--app-working-dots-mask);border-radius:0;scale:1.5;animation:none}',
  '[data-look=new] .cce-status-dot[data-status="waiting"]{background:var(--dot-waiting,var(--app-waiting-mark));' +
    "box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dot-waiting,var(--app-waiting-mark)) 35%,transparent);animation:none}",
  '[data-look=new] .cce-status-dot[data-status="done"]{background:var(--app-spinner-foreground)}',
];

function patchStatusDotsCss(css: string, newLook = false): { patched: string; count: number } {
  let patched = css;
  let count = 0;

  const dotStyles = [
    "",
    "/* cce-patch: session status dots */",
    ".cce-status-dot{" +
      "width:6px;" +
      "height:6px;" +
      "border-radius:50%;" +
      "flex-shrink:0;" +
      "align-self:center;" +
      "transition:background-color .3s ease" +
    "}",
    '.cce-status-dot[data-status="done"]{background:#22C55E}',
    '.cce-status-dot[data-status="running"]{background:#3B82F6;animation:cce-pulse 2s ease-in-out infinite}',
    '.cce-status-dot[data-status="waiting"]{background:#F97316;animation:cce-pulse 1.5s ease-in-out infinite}',
    '.cce-status-dot[data-status="seen"]{background:#6B7280}',
    // 2.1.280+ renders its own dot in Session Manager rows; ours is always the
    // first child, so hide the upstream one after it — one dot, one legend.
    ".cce-status-dot~[data-status-dot]{display:none}",
    "@keyframes cce-pulse{0%,100%{opacity:1}50%{opacity:.4}}",
    ...(newLook ? NEW_LOOK_DOT_RULES : []),
  ].join("\n");

  patched += dotStyles;
  count++;
  console.log(`  Added status dot CSS${newLook ? " (the new look's marks)" : ""}`);

  return { patched, count };
}

// ── Webview JS patches: default includeSelection to OFF ──
function patchIncludeSelectionDefault(code: string): { patched: string; count: number } {
  let patched = code;
  let count = 0;

  // Strategy: find the STATE OWNER — the component that defines the toggle callback
  // "includeSelection:VAR,onToggleIncludeSelection:()=>SETTER(..."
  // This distinguishes the owner (with arrow function setter) from components that
  // merely receive includeSelection as a prop parameter.
  const ownerRe = /includeSelection:([\w$]+),onToggleIncludeSelection:\(\)=>([\w$]+)\(/;
  const ownerMatch = patched.match(ownerRe);

  if (!ownerMatch) {
    // 2.1.280+ removed the toggle entirely.
    return patchSelectionOptIn(patched);
  }

  const stateVar = ownerMatch[1];
  const setterVar = ownerMatch[2];
  console.log(`  Found includeSelection state owner: [${stateVar},${setterVar}]`);

  // Find the state initializer matching BOTH the state var and setter.
  // Supports the classic `[VAR,SETTER]=REACT.useState(!0)` form AND the newer
  // bundles' bare minified hook alias `[VAR,SETTER]=oe(!0)` (2.1.186+).
  const esc = (v: string) => v.replace(/[$]/g, "\\$");
  const stateRe = new RegExp(
    `\\[${esc(stateVar)},${esc(setterVar)}\\]=[\\w$.]+\\(!0\\)`
  );
  const stateMatch = patched.match(stateRe);

  if (stateMatch) {
    const original = stateMatch[0];
    const flipped = original.replace(/\(!0\)$/, "(!1)");
    patched = patched.replace(original, flipped);
    count++;
    console.log(`  Changed ${original} → ${flipped}`);
  } else {
    // Check if already patched
    const alreadyRe = new RegExp(
      `\\[${esc(stateVar)},${esc(setterVar)}\\]=[\\w$.]+\\(!1\\)`
    );
    if (alreadyRe.test(patched)) {
      console.log("  Already patched: includeSelection default is !1");
    } else {
      console.log(`  Could not find state initializer for [${stateVar},${setterVar}]`);
    }
  }

  return { patched, count };
}

// ── Webview JS patches: current file/selection is opt-in per session (2.1.280+) ──
// 2.1.280 dropped the include-selection toggle. The session's `selection` signal
// now follows the editor and send() attaches it to every prompt — the open file as
// <ide_opened_file>, highlighted lines as <ide_selection> — until the chip's ×
// dismisses it, and any new selection or file switch brings it straight back.
// Rebuild the old per-session opt-in on top of that model:
//   • session.cceSelOn signal, off for every new session
//   • the selection's text is only written for Claude while it's on: into a prompt
//     (send()) and, since 2.1.354, for a voice call
//   • the chip's × turns it off again, instead of hiding the chip
//   • while off, the footer shows the chip dimmed (the old inactive look);
//     clicking it attaches
/** The opt-in, as the session's own code reads it. */
const SELECTION_ON = "this.cceSelOn?.value===!0";

// send() puts the selection into the prompt in one statement, which also notes what went along:
//   2.1.280  if(INCLUDE&&!SAME(this.lastSentSelection,this.selection.value))P=this.selection.value,this.lastSentSelection=P;
//   2.1.334  if(INCLUDE&&(!SAME(this.lastSentSelection,this.selection.value)||this.canTakeBack(this.queuedWith.selection)))…
//   later    compares a local instead: the selection when send was pressed (2.1.337), which comes from
//            this.attachedSelection (2.1.348), then this.sendableSelection (2.1.352)
// The opt-in goes in front of the whole rest of the condition, bracket-matched and in parentheses of
// its own: what it compares makes no difference, while it's off nothing in there runs. Returns where
// the rest starts and ends, and the end of the block the statement is in.
function selectionGate(code: string): { rest: number; close: number; blockEnd: number } | undefined {
  const gates = [...code.matchAll(/(?<![\w$.])if\([\w$]+&&(?=[^;{}]*\(this\.lastSentSelection,)/g)].flatMap((m) => {
    const close = findClose(code, m.index! + 2);
    if (close < 0) return [];
    const end = code[close + 1] === "{" ? findClose(code, close + 1) : code.indexOf(";", close);
    if (!code.slice(close + 1, end + 1).includes("this.lastSentSelection=")) return [];
    return [{ rest: m.index! + m[0].length, close, blockEnd: scanToClose(code, end + 1, 60000) }];
  });
  return gates.length === 1 ? gates[0] : undefined;
}

/** The innermost `function NAME(…){…}` around `at`: its name, the `(` of its parameters and its end. */
function functionAround(code: string, at: number): { name: string; params: number; end: number } | undefined {
  const from = Math.max(0, at - 60000);
  for (const m of [...code.substring(from, at).matchAll(/function ([\w$]+)\(/g)].reverse()) {
    const params = from + m.index! + m[0].length - 1;
    const body = findClose(code, params) + 1;
    if (body < 1 || body > at || code[body] !== "{") continue;
    const end = findClose(code, body, 200000);
    if (end > at) return { name: m[1], params, end };
  }
  return undefined;
}

/** Where argument (or parameter) number `index` of the list that opens at `open` starts and ends. */
function listItem(code: string, open: number, index: number): [from: number, to: number] | undefined {
  for (let from = open + 1; ; index--) {
    const to = scanToClose(code, from, 20000, true);
    if (to < 0 || (index > 0 && code[to] !== ",")) return undefined;
    if (index === 0) return [from, to];
    from = to + 1;
  }
}

// Every place that writes the selection for Claude, opened by the opt-in. One function writes that
// text (`<ide_selection>…`), and each use of it has to be one of these:
//   • in the function that writes a prompt, PROMPT(TEXT,FILES,SELECTION,…): up to 2.1.352 it writes the
//     selection's text itself, since 2.1.354 through a function of its own. send() hands it the
//     selection, which gets the opt-in; a prompt held until the first answer gets `void 0`
//   • for a voice call (2.1.354+), which is told the selection ahead of the prompt that is spoken next:
//     `let TEXT=SELECTION&&WRITE(…);…{op:"set_selection",…}`, in an effect, so a click on the chip counts
// Any other use is a way to Claude the opt-in doesn't cover: undefined then, and nothing is patched.
function gateSelectionText(code: string, gate: { close: number; blockEnd: number }): Edit[] | undefined {
  const texts = [...code.matchAll(/`<ide_selection>/g)];
  const writer = texts.length === 1 ? functionAround(code, texts[0].index!) : undefined;
  const written = writer && code.slice(texts[0].index!, writer.end).match(/\$\{([\w$]+)\.selectedText\}/)?.[1];
  if (!writer || !written) return undefined;

  const edits: Edit[] = [];
  const seen = new Map<string, string>(); // the functions followed so far, and their parameter
  let sent = false;
  // Whether every use of `fn`, which takes the selection as its parameter `name`, is a known one.
  const covered = (fn: { name: string; params: number }, name: string): boolean => {
    if (seen.has(fn.name)) return seen.get(fn.name) === name;
    seen.set(fn.name, name);
    let index = 0;
    let param = listItem(code, fn.params, index);
    while (param && code.slice(...param).split("=")[0] !== name) param = listItem(code, fn.params, ++index);
    if (!param) return false; // it gets the selection from somewhere else
    return [...code.matchAll(new RegExp(`(?<![\\w$.])${escRe(fn.name)}(?![\\w$])`, "g"))].every((m) => {
      const at = m.index!;
      const open = at + fn.name.length;
      if (open === fn.params) return true; // its own declaration
      const range = code[open] === "(" ? listItem(code, open, index) : undefined;
      if (!range) return false;
      const given = code.slice(...range);
      if (given === "void 0") return true;
      if (at > gate.close && at < gate.blockEnd) {
        edits.push([range[0], 0, `${SELECTION_ON}?`], [range[1], 0, ":void 0"]);
        return (sent = true);
      }
      const close = findClose(code, open);
      const end = scanToClose(code, close + 1, 2000);
      if (close > 0 && end > 0 && /let [\w$]+=[\w$]+&&$/.test(code.substring(at - 40, at)) &&
          code[close + 1] === ";" && code.slice(close, end).includes('{op:"set_selection",')) {
        edits.push([at, 0, `(${SELECTION_ON}?`], [close + 1, 0, ":void 0)"]);
        return true;
      }
      const outer = functionAround(code, at);
      return outer !== undefined && covered(outer, given);
    });
  };
  return covered(writer, written) && sent ? edits : undefined;
}

function patchSelectionOptIn(code: string): { patched: string; count: number } {
  // Locate every anchor before changing anything: gating the selection without the chip
  // change would leave no way to attach a selection at all.
  const field = code.match(/selection=([\w$]+)\(void 0\);dismissedSelection;/);
  const gate = selectionGate(code);
  const texts = gate && gateSelectionText(code, gate);
  const dismiss = code.match(/dismissSelection\(\)\{([^}]*)\}/);
  // function CHIP({currentSelection:S,onRemove:R}){let L=LABEL(S);return JSXS("span",{className:CSS.selectionChip,…
  const chip = code.match(/function ([\w$]+)\(\{currentSelection:([\w$]+),onRemove:[\w$]+\}\)\{let [\w$]+=([\w$]+)\(\2\);return ([\w$]+)\("span",\{className:([\w$]+)\.selectionChip/);
  // The chip is rendered once, by the input footer: `SEL&&JSX(CHIP,{currentSelection:SEL,onRemove:FN})`.
  const render = chip && code.match(
    new RegExp(`([\\w$]+)&&([\\w$]+)\\(${escRe(chip[1])},\\{currentSelection:\\1,onRemove:([\\w$]+)\\}\\)`)
  );
  // The footer's own `session` prop: the nearest component signature before the render that
  // encloses it (bracket-matched). 2.1.337 made the footer anonymous: `memo(function({session:t,…}){`.
  const footerSession = (() => {
    if (!render || render.index === undefined) return undefined;
    const from = Math.max(0, render.index - 20000);
    const sig = [...code.substring(from, render.index).matchAll(/function(?: [\w$]+)?\(\{session:([\w$]+),/g)].pop();
    if (!sig) return undefined;
    const bodyOpen = code.indexOf("}){", from + sig.index!) + 2;
    const bodyClose = bodyOpen > 1 && bodyOpen < render.index ? findClose(code, bodyOpen, 200000) : -1;
    return bodyClose > render.index ? sig[1] : undefined;
  })();

  const missing = [
    !field && "session selection field",
    !gate && "send() selection gate",
    gate && !texts && "every place that writes the selection for Claude",
    !dismiss && "dismissSelection()",
    !chip && "selection chip",
    chip && !render && "selection chip render",
    render && !footerSession && "footer session prop",
  ].filter(Boolean);
  if (missing.length > 0 || !field || !gate || !texts || !dismiss || !chip || !render || !footerSession) {
    console.log(`  Could not find includeSelection toggle or selection chip (missing: ${missing.join(", ")})`);
    return { patched: code, count: 0 };
  }

  const [, chipFn, , labelFn, jsxs, chipCss] = chip;
  const [renderSrc, selVar, jsx, onRemove] = render;
  const s = footerSession;
  // The chip's file icon, so the off state looks like the chip (optional). Since 2.1.333 the new
  // look shows another icon for selected lines first: `children:[COND?ICON:JSX(FILE_ICON,{}),…`.
  const icon = code.substring(chip.index!, chip.index! + 800)
    .match(/children:\[(?:[^\[\]]*?:)?[\w$]+\(([\w$]+),\{\}\),[\w$]+\("span",\{children:/)?.[1];

  const label = `${labelFn}(${selVar})`;
  const offChip =
    `${jsxs}("button",{type:"button",className:${chipCss}.footerButton+" cce-sel-off",` +
    `title:"Not showing Claude your current file selection ("+${label}+"). Click to attach.",` +
    `onClick:()=>{if(${s}.cceSelOn)${s}.cceSelOn.value=!0},` +
    `children:[${icon ? `${jsx}(${icon},{}),` : ""}${jsx}("span",{children:${label}})]})`;
  const onChip = `${jsx}(${chipFn},{currentSelection:${selVar},onRemove:${onRemove}})`;

  const edits: Edit[] = [
    [field.index!, field[0].length, `selection=${field[1]}(void 0);cceSelOn=${field[1]}(!1);dismissedSelection;`],
    [gate.rest, 0, `${SELECTION_ON}&&(`],
    [gate.close, 0, ")"],
    ...texts,
    [dismiss.index!, dismiss[0].length, `dismissSelection(){if(this.cceSelOn)this.cceSelOn.value=!1;else{${dismiss[1]}}}`],
    // Only a flag that is exactly on shows the attached chip — matches the send() gate.
    [render.index!, renderSrc.length, `${selVar}&&(${s}.cceSelOn?.value===!0?${onChip}:${offChip})`],
  ];
  // The next message's selection, for its size (the notice that it may be too long) and, during a
  // voice call, for whether a typed prompt can go to the call: only an attached one counts. Optional.
  const next = [...code.matchAll(/(?<![\w$.])selectionForNextMessage\(\)\{/g)];
  if (next.length === 1) edits.push([next[0].index! + next[0][0].length, 0, `if(!(${SELECTION_ON}))return;`]);
  // A fork can take a message along (2.1.354+), which is sent in the new session, where the opt-in
  // starts off: an attached selection goes along and stays attached there. Optional: without it the
  // message goes without the selection.
  const from = code.match(/(?<![\w$])selection:(?!this\.)([\w$]+)\.sendableSelection(?=[,}])/);
  const to = code.match(/return await ([\w$]+)\.send\(([\w$]+)\.text,\2\.files,!0,\{kind:"human"\},\{inlinePastes:\2\.pastes,atPress:\{selection:\2\.selection,/);
  if (from && to) {
    edits.push(
      [from.index! + "selection:".length, 0, `${from[1]}.cceSelOn?.value===!0?`],
      [from.index! + from[0].length, 0, ":void 0"],
      [to.index! + "return ".length, 0, `${to[2]}.selection&&${to[1]}.cceSelOn&&(${to[1]}.cceSelOn.value=!0),`],
    );
  } else if (code.includes("forkAndStay(")) {
    console.log("  Forks: an attached selection doesn't go along with a fork's first message (its shape is new)");
  }

  console.log(`  2.1.280+ selection chip (${chipFn}): current file/selection now opt-in per session, off by default`);
  return { patched: applyEdits(code, edits), count: edits.length };
}

// ── Webview CSS patches: dimmed selection chip while not attached ──
function patchSelectionCss(css: string): { patched: string; count: number } {
  // Same look as the pre-2.1.280 inactive include-selection button.
  const rules = "\n/* cce-patch: selection chip, not attached */\n.cce-sel-off{opacity:.5}\n.cce-sel-off:hover{opacity:1}";
  console.log("  Added dimmed selection chip CSS");
  return { patched: css + rules, count: 1 };
}

// ── Webview JS patches: keep each session's draft ──
// Switching sessions remounts the chat view (the app keys it by the session's
// internalId), and a half-written message lives in component state that dies with
// it: the text in the input's `useState("")` (next to the set of @-mentions it
// highlights), the attachments in the chat view's `useState([])`. Keep the draft
// on the session object instead, which outlives the view:
//   • the input and the chat view start from session.cceDraft instead of empty
//   • effects write every change back, so sending (which empties both) clears it
//   • on mount the text goes back into the contentEditable; the caret moves to the
//     end on the input's first focus, so restoring never takes focus itself
//   • an existing session's text (not its attachments: images run to megabytes)
//     is mirrored to localStorage as `cce-draft:<sessionId>`, so drafts survive a
//     window reload; entries not written for 30 days are dropped
// The runtime is prepended to the bundle (a plain script) so it exists before the
// first render; every call is guarded, a draft must never break the input.
// 2.1.300 and later keep the text and attachments themselves (session.composerDraft);
// patchComposerDraft adds the rest on top of that, with the same runtime.
const DRAFT_RUNTIME = `/* cce-patch: per-session drafts */window.__cceDraft=(()=>{
var PREFIX="cce-draft:",MAX_AGE=30*864e5,pruned=!1,
key=function(s){var id=s.sessionId&&s.sessionId.value;return id?PREFIX+(s.isRemote&&s.isRemote.value?"remote:":"")+id:null},
load=function(k){try{var v=JSON.parse(localStorage.getItem(k)||"null");return v&&typeof v.text==="string"?v:null}catch(e){return null}},
drop=function(k){try{localStorage.removeItem(k)}catch(e){}},
prune=function(){if(pruned)return;pruned=!0;try{for(var i=localStorage.length-1;i>=0;i--){
  var k=localStorage.key(i),v=k&&k.indexOf(PREFIX)===0?load(k):0;if(v===null||v&&!(Date.now()-v.t<MAX_AGE))drop(k)}}catch(e){}},
draft=function(s){if(s.cceDraft)return s.cceDraft;prune();var k=key(s),v=k&&load(k);
  if(v&&s.composerDraft==="")s.composerDraft=v.text;
  return s.cceDraft={text:v?v.text:"",mentions:v&&Array.isArray(v.mentions)?v.mentions:[],files:[],key:v?k:null}};
return{
text:function(s){var d;try{d=draft(s)}catch(e){}try{return typeof s.composerDraft==="string"?s.composerDraft:d?d.text:""}catch(e){return""}},
mentions:function(s){try{return new Set(draft(s).mentions)}catch(e){return new Set}},
files:function(s){try{return draft(s).files}catch(e){return[]}},
saveInput:function(s,text,mentions){try{
  var d=draft(s),k=key(s);d.text=text;d.mentions=Array.from(mentions);
  if(d.key&&d.key!==k)drop(d.key);d.key=k;if(!k)return;
  if(text.trim())localStorage.setItem(k,JSON.stringify({t:Date.now(),text:text,mentions:d.mentions}));else drop(k);
}catch(e){}},
saveFiles:function(s,files){try{draft(s).files=files}catch(e){}},
restore:function(el,text){try{
  if(!el||!text||el.textContent)return;el.textContent=text;
  var end=function(){try{var r=document.createRange(),sel=getSelection();r.selectNodeContents(el);r.collapse(!1);sel.removeAllRanges();sel.addRange(r)}catch(e){}};
  if(document.activeElement===el)end();else el.addEventListener("focus",end,{once:!0});
}catch(e){}}
}})();
`;

// React's hook exports keep their source shape, `o=function($,J){return Bz.current.useEffect($,J)}`:
// the alias of hook NAME from the same React (dispatcher) as the given useState alias.
function reactHook(code: string, name: string, useState: string): string | undefined {
  const hooks = (hook: string) =>
    [...code.matchAll(new RegExp(`([\\w$]+)=function\\(([\\w$]+)(?:,([\\w$]+))?\\)\\{return ([\\w$]+)\\.current\\.${hook}\\(\\2(?:,\\3)?\\)\\}`, "g"))]
      .map((m) => ({ name: m[1], dispatcher: m[4] }));
  const dispatcher = hooks("useState").find((h) => h.name === useState)?.dispatcher;
  return dispatcher && hooks(name).find((h) => h.dispatcher === dispatcher)?.name;
}

function patchDraftPersistence(code: string): { patched: string; count: number } {
  if (code.includes(".composerDraft")) return patchComposerDraft(code);

  // The message input: forwardRef(function({session:S,onSubmit:…},REF){HOOK();let[TEXT,SET]=useState("")…
  const inputs = [...code.matchAll(/\(function\(\{session:([\w$]+),onSubmit:[^)]*?\},[\w$]+\)\{[\w$]+\(\);let\[([\w$]+),[\w$]+\]=([\w$]+)\(""\)/g)];
  const input = inputs.length === 1 ? inputs[0] : undefined;
  const [, s = "", text = "", useState = ""] = input ?? [];
  const inputAt = input?.index ?? -1;
  const inputHead = code.substring(inputAt, inputAt + 5000);
  // …its @-mention set, `[M,SET]=useState(()=>new Set)`, and the ref of its
  // contentEditable, both declared at the top of the same component.
  const mentions = input && inputHead.match(new RegExp(`\\[([\\w$]+),[\\w$]+\\]=${escRe(useState)}\\(\\(\\)=>new Set\\)`));
  const editable = input && code.substring(inputAt, inputAt + 60000).match(/\("div",\{ref:([\w$]+),contentEditable:"plaintext-only"/)?.[1];
  const editableOwn = !!editable && new RegExp(`(?<![\\w$])${escRe(editable)}=[\\w$]+\\(null\\)`).test(inputHead);

  // Take the effects from the same React as the input's useState.
  const useEffect = input && reactHook(code, "useEffect", useState);
  const useLayoutEffect = input && reactHook(code, "useLayoutEffect", useState);

  // The chat view, function CHAT({session:S,context:C,onCreateNewSession:…}){HOOK();…
  // Its attachments are the state it hands the input as `attachedFiles:FILES,onRemoveFile:`.
  const chat = code.match(/function [\w$]+\(\{session:([\w$]+),context:[\w$]+,onCreateNewSession:[^)]*\}\)\{[\w$]+\(\);/);
  const chatAt = chat?.index ?? -1;
  const files = chat && code.substring(chatAt, chatAt + 150000).match(/attachedFiles:([\w$]+),onRemoveFile:/)?.[1];
  const filesState = files && code.substring(chatAt, chatAt + 5000)
    .match(new RegExp(`\\[${escRe(files)},[\\w$]+\\]=${escRe(useState)}\\(\\[\\]\\)`));

  // All or nothing: restoring without saving (or the reverse) would be worse than neither.
  const missing = [
    !input && (inputs.length > 1 ? "unique message input" : "message input"),
    input && !mentions && "input @-mention state",
    input && !editableOwn && "input contentEditable",
    input && !useEffect && "useEffect",
    input && !useLayoutEffect && "useLayoutEffect",
    !chat && "chat view",
    chat && !files && "chat view attachments",
    files && !filesState && "attachments state",
  ].filter(Boolean);
  if (missing.length > 0 || !input || !mentions || !editable || !useEffect || !useLayoutEffect || !chat || !files || !filesState) {
    console.log(`  Could not find the message input or its chat view (missing: ${missing.join(", ")})`);
    return { patched: code, count: 0 };
  }

  // Upstream counts text in the input as typing for 1.5s (`promptInputActive`, which
  // holds back a pending permission prompt). A restored draft isn't typing: clear
  // the flag right after that effect's first run. Optional — without it, a pending
  // permission prompt just shows 1.5s late in a session that had a draft.
  const typingEffect = code.substring(inputAt, inputAt + 60000).match(new RegExp(
    `\\(\\(\\)=>\\{let ([\\w$]+)=${escRe(text)}\\.trim\\(\\)\\.length>0;if\\(${escRe(s)}\\.promptInputActive\\.value=\\1,!\\1\\)return;[^]*?\\},\\[${escRe(text)},${escRe(s)}\\]\\);`,
  ));

  const D = "window.__cceDraft";
  const m = mentions[1];
  const cs = chat[1];
  const edits: [at: number, length: number, insert: string][] = [
    // The text starts from the draft.
    [inputAt + input[0].length - '("")'.length, '("")'.length, `(()=>${D}.text(${s}))`],
    // So do the @-mentions; both are saved on every change (and when the session
    // gets its id), and the text is put back into the contentEditable on mount.
    [inputAt + mentions.index!, mentions[0].length,
      mentions[0].slice(0, -"(()=>new Set)".length) + `(()=>${D}.mentions(${s}))` +
      `,__cceDraftInput=(${useEffect}(()=>{${D}.saveInput(${s},${text},${m})},[${s},${text},${m},${s}.sessionId?.value]),` +
      `${useLayoutEffect}(()=>{${D}.restore(${editable}.current,${text})},[]),0)`],
    // The attachments start from the draft and are saved on every change.
    [chatAt + filesState.index!, filesState[0].length,
      filesState[0].slice(0, -"([])".length) + `(()=>${D}.files(${cs}))` +
      `,__cceDraftFiles=${useEffect}(()=>{${D}.saveFiles(${cs},${files})},[${cs},${files}])`],
  ];
  if (typingEffect) {
    edits.push([inputAt + typingEffect.index! + typingEffect[0].length, 0,
      `${useEffect}(()=>{if(${text})${s}.promptInputActive.value=!1},[]);`]);
  }
  let patched = code;
  for (const [at, length, str] of edits.sort((a, b) => b[0] - a[0])) {
    patched = patched.slice(0, at) + str + patched.slice(at + length);
  }
  console.log(`  Drafts kept per session (input: text ${text}, mentions ${m}, editable ${editable}; chat view: attachments ${files})`);
  if (!typingEffect) console.log("  Note: typing-activity effect not found — a restored draft holds back a pending permission prompt for 1.5s");
  return { patched: DRAFT_RUNTIME + patched, count: edits.length + 1 };
}

// ── Webview JS patches: the rest of the draft, on top of upstream's (2.1.300+) ──
// 2.1.300 keeps drafts itself: the input starts from `session.composerDraft` (the
// contentEditable's text is written back when the input unmounts, and the caret goes
// to the end on its first focus), and the attachments live in the
// `session.composerAttachments` signal. Two things are still missing:
//   • the @-mention set starts empty on every mount, so the @-mentions in a kept
//     draft lose their highlight
//   • the draft lives in memory only, so a window reload drops it
// The input seeds its text and @-mentions from the runtime above and saves both on
// every change. After a reload the runtime puts the stored text into
// session.composerDraft before the input reads it, so upstream's own restore, caret
// and typing-activity handling apply to it as to any kept draft.
function patchComposerDraft(code: string): { patched: string; count: number } {
  // forwardRef(function({session:S,onSubmit:…},REF){HOOK();let[TEXT,SET]=useState(S.composerDraft)…
  const inputs = [...code.matchAll(/\(function\(\{session:([\w$]+),onSubmit:[^)]*?\},[\w$]+\)\{[\w$]+\(\);let\[([\w$]+),[\w$]+\]=([\w$]+)\(\1\.composerDraft\)/g)];
  const input = inputs.length === 1 ? inputs[0] : undefined;
  const [, s = "", text = "", useState = ""] = input ?? [];
  const inputAt = input?.index ?? -1;
  // …and its @-mention set, `[M,SET]=useState(()=>new Set)`, declared at the top of it.
  const mentions = input && code.substring(inputAt, inputAt + 5000)
    .match(new RegExp(`\\[([\\w$]+),[\\w$]+\\]=${escRe(useState)}\\(\\(\\)=>new Set\\)`));
  const useEffect = input && reactHook(code, "useEffect", useState);

  const missing = [
    !input && (inputs.length > 1 ? "unique message input" : "message input"),
    input && !mentions && "input @-mention state",
    input && !useEffect && "useEffect",
  ].filter(Boolean);
  if (missing.length > 0 || !input || !mentions || !useEffect) {
    console.log(`  Could not find the message input (missing: ${missing.join(", ")})`);
    return { patched: code, count: 0 };
  }

  const D = "window.__cceDraft";
  const m = mentions[1];
  const seed = `(${s}.composerDraft)`;
  const edits: [at: number, length: number, insert: string][] = [
    // The text starts from the kept draft, or after a reload from localStorage.
    [inputAt + input[0].length - seed.length, seed.length, `(()=>${D}.text(${s}))`],
    // So do the @-mentions; both are saved on every change (and when the session
    // gets its id).
    [inputAt + mentions.index!, mentions[0].length,
      mentions[0].slice(0, -"(()=>new Set)".length) + `(()=>${D}.mentions(${s}))` +
      `,__cceDraftInput=${useEffect}(()=>{${D}.saveInput(${s},${text},${m})},[${s},${text},${m},${s}.sessionId?.value])`],
  ];
  let patched = code;
  for (const [at, length, str] of edits.sort((a, b) => b[0] - a[0])) {
    patched = patched.slice(0, at) + str + patched.slice(at + length);
  }
  console.log(`  2.1.300+ drafts: @-mentions kept per session, text kept across reloads (input: text ${text}, mentions ${m})`);
  return { patched: DRAFT_RUNTIME + patched, count: edits.length + 1 };
}

// ── Webview JS patches: default reasoning effort to max ──
function patchDefaultEffortMax(code: string): { patched: string; count: number } {
  let patched = code;
  let count = 0;

  // Find: effortLevel=OBSERVABLE(void 0)  →  effortLevel=OBSERVABLE("max")
  // The observable constructor (E0, etc.) is minified, so capture it dynamically.
  // Context: ...fastModeState=E0("off");effortLevel=E0(void 0);todos=E0([])...
  const initRe = /effortLevel=([\w$]+)\(void 0\)/;
  const initMatch = patched.match(initRe);

  if (initMatch) {
    const obsConstructor = initMatch[1];
    const original = initMatch[0];
    const replacement = `effortLevel=${obsConstructor}("max")`;
    patched = patched.replace(original, replacement);
    count++;
    console.log(`  Changed ${original} → ${replacement}`);
  } else {
    // Check if already patched
    if (/effortLevel=[\w$]+\("max"\)/.test(patched)) {
      console.log('  Already patched: effortLevel default is "max"');
    } else {
      console.log("  Could not find effortLevel observable initializer");
    }
  }

  return { patched, count };
}

// ── Extension JS patches: default --effort to max ──
function patchExtensionEffortMax(code: string): { patched: string; count: number } {
  let patched = code;
  let count = 0;

  // Find: if(this.options.effort)ARGS.push("--effort",this.options.effort)
  //   or, 2.1.296+ (flags passed as `--flag=value`):
  //       if(this.options.effort)ARGS.push(FLAG("--effort",this.options.effort))
  // Replace with: ARGS.push(…"--effort",this.options.effort||"max"…)
  // This ensures the CLI always receives --effort max unless explicitly overridden.
  // Nothing else does: the webview's effortLevel default (patchDefaultEffortMax) only
  // sets what the picker shows until the CLI reports the level it actually runs at.
  const effortRe = /if\(this\.options\.effort\)(([\w$]+)\.push\((?:[\w$]+\()?"--effort",this\.options\.effort)(?=\))/;
  const effortMatch = patched.match(effortRe);

  if (effortMatch) {
    const argsVar = effortMatch[2];
    const original = effortMatch[0];
    const replacement = `${effortMatch[1]}||"max"`;
    patched = patched.replace(original, () => replacement);
    count++;
    console.log(`  Changed conditional --effort to default "max" (args var: ${argsVar})`);
  } else {
    // Check if already patched
    if (/\.push\((?:[\w$]+\()?"--effort",this\.options\.effort\|\|"max"\)/.test(patched)) {
      console.log('  Already patched: --effort defaults to "max"');
    } else {
      console.log("  Could not find --effort push pattern in extension.js");
    }
  }

  return { patched, count };
}

// ── Extension JS patches (feature flags) ──
function patchExtensionJs(code: string): { patched: string; count: number } {
  let patched = code;
  let count = 0;

  const targets = [
    "claude-vscode.sessionsListEnabled",
    "claude-vscode.primaryEditorEnabled",
  ];

  for (const target of targets) {
    const escaped = target.replace(/\./g, "\\.");
    // Check if already hardcoded to !0
    const alreadyEnabled = new RegExp(`"${escaped}",!0`);
    if (alreadyEnabled.test(patched)) {
      console.log(`  Already enabled: ${target}`);
      continue;
    }
    // Match dynamic flag: "flag",!!VAR.VAR
    const re = new RegExp(
      `"${escaped}",!![a-zA-Z_$][a-zA-Z0-9_$]*\\.[a-zA-Z_$][a-zA-Z0-9_$]*`,
      "g"
    );
    const matches = patched.match(re);
    if (matches) {
      patched = patched.replace(re, `"${target}",!0`);
      count += matches.length;
      console.log(`  Enabled ${matches.length}x: ${target}`);
    } else {
      // 2.1.334 dropped sessionsListEnabled: the Session Manager view is always there. 2.1.337 dropped
      // primaryEditorEnabled (2.1.335 already set it to !0 itself): its command no longer has a `when` clause.
      console.log(`  Not in this version (nothing to enable): ${target}`);
    }
  }

  return { patched, count };
}

/**
 * From this version on, every class the panel's rules name is in the bundle (checked on 2.1.340
 * and 2.1.341), so one that is missing is a rename the patch hasn't followed (2.1.330's group
 * indent was one) and fails its verify line. Older versions lack some (2.1.220 has no session
 * groups): there a missing class only skips the rules that name it.
 */
const EVERY_CLASS_SINCE = "2.1.340";

/**
 * The CSS patches for one stylesheet of the webview (`name` is its file name, for the log), and
 * the verify lines they answer to. The dot and chip rules need no anchor, so they always apply.
 * With `everyClass`, a line fails when any class its rules name is missing (EVERY_CLASS_SINCE).
 */
function patchStylesheet(name: string, original: string, wvJsOriginal: string, remote: boolean, everyClass: boolean): { patched: string; count: number; checks: [string, boolean][] } {
  let css = original;
  let count = 0;
  const checks: [string, boolean][] = [];
  const step = <R extends { patched: string; count: number }>(title: string, patchFn: (css: string) => R, check?: [string, (result: R) => boolean]) => {
    console.log(`\n[webview/${name} — ${title}]`);
    const result = patchFn(css);
    css = result.patched;
    count += result.count;
    if (check) checks.push([`${check[0]} (${name})`, check[1](result)]);
  };
  const applied = (r: { patched: string; count: number; skipped: string[] }) => r.count > 0 && (!everyClass || r.skipped.length === 0);
  // newLook.css is the new look's whole stylesheet (`<body data-look="new">`): our sections follow its design there.
  const newLook = name === "newLook.css";
  step("sidebar", (c) => patchWebviewCss(c, wvJsOriginal), ["panel styled as a sidebar", (r) => r.missing.length === 0]);
  if (newLook) step("new look: sessions card → panel", (c) => patchNewLookPanelCss(c, wvJsOriginal), ["new look card → panel", applied]);
  step("panel look + resize handle", (c) => patchSessionsPanelCss(c, wvJsOriginal, newLook), ["panel look", applied]);
  step("status dots", (c) => patchStatusDotsCss(c, newLook));
  step("selection chip", patchSelectionCss);
  if (remote) step("Connection tab", (c) => patchConnectionCss(c, wvJsOriginal, console.log, newLook), ["Connection tab style", applied]);
  return { patched: css, count, checks };
}

/**
 * What one editor's patch did: `ok` when anything was applied (or reverted), and every verify
 * line with its result. `failed` names the lines that failed: features missing or broken until
 * patch.ts is updated for this version. The update gate holds a version while any line fails.
 */
export interface PatchReport {
  ok: boolean;
  checks: [string, boolean][];
  failed: string[];
}

export function patchOne(extDir: string, label: string, revert: boolean, remote: boolean): PatchReport {
  const extJs = join(extDir, "extension.js");
  const extJsBak = join(extDir, "extension.js.bak");
  const webviewJs = join(extDir, "webview", "index.js");
  const webviewJsBak = join(extDir, "webview", "index.js.bak");
  const webviewCss = join(extDir, "webview", "index.css");
  const webviewCssBak = join(extDir, "webview", "index.css.bak");
  // 2.1.333+: the webview loads newLook.css instead of index.css while Claude Code's new look
  // (`claudeCode.newLook`) is on. It's a whole stylesheet of its own, so it gets the same patches.
  const newLookCss = join(extDir, "webview", "newLook.css");
  const newLookCssBak = join(extDir, "webview", "newLook.css.bak");
  const stylesheets = [[webviewCss, webviewCssBak], [newLookCss, newLookCssBak]].filter(([css, bak]) => existsSync(css) || existsSync(bak));

  console.log(`\n${"=".repeat(60)}`);
  console.log(`  ${label}`);
  console.log(`  ${extDir}`);
  console.log("=".repeat(60));

  if (revert) {
    let reverted = 0;
    for (const [src, dst] of [[extJsBak, extJs], [webviewJsBak, webviewJs], [webviewCssBak, webviewCss], [newLookCssBak, newLookCss]]) {
      if (existsSync(src)) {
        copyWhole(src, dst);
        reverted++;
        console.log(`  Reverted ${dst}`);
      }
    }
    const removedBridge = removeRemoteBridge(extDir);
    if (removedBridge) console.log(`  Removed ${REMOTE_DIR}`);
    if (reverted === 0 && !removedBridge) {
      console.error("  No backup files found — skipping.");
      return { ok: false, checks: [], failed: [] };
    }
    return { ok: true, checks: [], failed: [] };
  }

  // Create backups from originals (only if backup doesn't exist yet)
  for (const [file, bak] of [[extJs, extJsBak], [webviewJs, webviewJsBak], ...stylesheets]) {
    if (!existsSync(bak)) {
      copyWhole(file, bak);
      console.log(`  Backup: ${bak}`);
    }
  }

  // Always read from backups (the true originals)
  let totalPatches = 0;

  // 1. Patch extension.js (feature flags + default effort max)
  console.log("\n[extension.js — feature flags]");
  const extCode = readFileSync(extJsBak, "utf-8");
  let extPatched = extCode;
  let extCount = 0;

  const extFlagResult = patchExtensionJs(extPatched);
  extPatched = extFlagResult.patched;
  extCount += extFlagResult.count;

  console.log("\n[extension.js — default effort max]");
  const extEffortResult = patchExtensionEffortMax(extPatched);
  extPatched = extEffortResult.patched;
  extCount += extEffortResult.count;

  if (remote) {
    console.log("\n[extension.js — remote bridge hook]");
    const extRemoteResult = patchExtensionRemote(extPatched);
    extPatched = extRemoteResult.patched;
    extCount += extRemoteResult.count;
  }

  if (extCount > 0) {
    writeWhole(extJs, extPatched);
    totalPatches += extCount;
  } else {
    console.log("  No extension.js patches needed.");
  }

  // The bridge the hook loads: remote-bridge/ → <ext>/cce-remote/ (stale copies go first).
  let bridgeFiles = 0;
  if (remote) {
    console.log(`\n[${REMOTE_DIR}/ — remote bridge files]`);
    try {
      bridgeFiles = installRemoteBridge(extDir);
      console.log(bridgeFiles > 0
        ? `  Copied ${bridgeFiles} file(s) to ${join(extDir, REMOTE_DIR)}`
        : "  remote-bridge/bridge.js not found — the bridge isn't installed");
    } catch (e) {
      console.log(`  Could not copy the bridge: ${e instanceof Error ? e.message : e}`);
    }
  } else if (removeRemoteBridge(extDir)) {
    console.log(`\n  Removed ${REMOTE_DIR} (--no-remote)`);
  }

  // 2. Patch webview/index.js (sidebar + status dots)
  const wvJsOriginal = readFileSync(webviewJsBak, "utf-8");
  let wvJsCode = wvJsOriginal;
  let wvJsCount = 0;

  console.log("\n[webview/index.js — sidebar]");
  const sidebarResult = patchWebviewJs(wvJsCode);
  wvJsCode = sidebarResult.patched;
  wvJsCount += sidebarResult.count;

  console.log("\n[webview/index.js — includeSelection default]");
  const selResult = patchIncludeSelectionDefault(wvJsCode);
  wvJsCode = selResult.patched;
  wvJsCount += selResult.count;

  console.log("\n[webview/index.js — default effort max]");
  const effortResult = patchDefaultEffortMax(wvJsCode);
  wvJsCode = effortResult.patched;
  wvJsCount += effortResult.count;

  console.log("\n[webview/index.js — status dots]");
  const dotsResult = patchSessionStatusDots(wvJsCode);
  wvJsCode = dotsResult.patched;
  wvJsCount += dotsResult.count;

  console.log("\n[webview/index.js — session drafts]");
  const draftResult = patchDraftPersistence(wvJsCode);
  wvJsCode = draftResult.patched;
  wvJsCount += draftResult.count;

  let connChecks = { attach: false, tab: false };
  if (remote) {
    console.log("\n[webview/index.js — Connection tab]");
    const connResult = patchWebviewConnection(wvJsCode);
    wvJsCode = connResult.patched;
    wvJsCount += connResult.count;
    connChecks = connResult.checks;
  }

  console.log("\n[webview/index.js — panel resize]");
  const panelClass = wvJsOriginal.match(/dropdown:"(dropdown_\w+)"/)?.[1];
  if (panelClass && wvJsCode.includes('className:"cce-sash"')) {
    const resizeResult = appendResizeScript(wvJsCode, panelClass);
    wvJsCode = resizeResult.patched;
    wvJsCount += resizeResult.count;
  } else {
    console.log("  Skipped: no resize handle in the panel (overlay element not found)");
  }

  // 3. Patch the stylesheets: webview/index.css, and newLook.css where there is one. Before the
  //    verify block: their checks are part of it. Without a readable version, every class counts.
  const version = (readJson(join(extDir, "package.json")) as { version?: unknown } | undefined)?.version;
  const everyClass = typeof version !== "string" || compareVersions(version, EVERY_CLASS_SINCE) >= 0;
  const cssResults = stylesheets.map(([css, bak]) => ({
    file: css,
    ...patchStylesheet(basename(css), readFileSync(bak, "utf-8"), wvJsOriginal, remote, everyClass),
  }));

  // Verify every step. The patches apply independently, so without this a failed anchor looks
  // like a partial success: the panel is styled as a sidebar but never rendered. Each line needs
  // positive evidence of its patch, so a moved anchor fails it instead of passing it (the update
  // gate holds a version while any line fails).
  console.log("\n[verify]");
  const checks: [string, boolean][] = [
    // Only extension.js makes sessions run at max; the webview default sets what the picker shows.
    ["CLI runs at effort max", /\.push\((?:[\w$]+\()?"--effort",this\.options\.effort\|\|"max"\)/.test(extPatched)],
    ["effort picker defaults to max", /effortLevel=[\w$]+\("max"\)/.test(wvJsCode)],
    ["sessions-always-open guard removed", wvJsCode.includes("/*patched:sessions-always-open*/")],
    ["isOpen forced true", /[\w$]+,\{isOpen:!0,onClose:/.test(wvJsCode)],
    // A list built only while the dropdown is open renders an empty panel (2.1.309).
    ["sessions list not gated on the dropdown", sidebarResult.listGated === false],
    // 2.1.333+: an open list makes permission prompts ignore keyboard answers. Every place
    // that marks it open must be the patched one (none before 2.1.333).
    ["keyboard answers not blocked by the panel", [...wvJsCode.matchAll(/\.historyOpen\.value=!0/g)]
      .every((m) => wvJsCode.substring(m.index! - 80, m.index!).includes("/*patched:history-not-open*/"))],
    // 2.1.339+: while open, the dropdown listens for presses on the whole document. Left in, it
    // would take every click in the window: no text selection in the chat, focus pulled to the input.
    ["clicks outside the panel left alone", sidebarResult.outsideClicks],
    // 2.1.347+ (new look): while open, the dropdown moves the focus into its search field whenever
    // the window gets it with nothing focused. Left in, every return to the window would land there.
    // 2.1.354+ (editor tabs): the way back into the tab gives the focus to the field that had it.
    ["window focus not pulled into the panel", sidebarResult.windowFocus],
    ["status dot injected", wvJsCode.includes("cce-status-dot")],
    ["current file/selection not attached by default", selResult.count > 0],
    // The handle renders whatever the state (2.1.339 renders the overlay, its slot, only while a prompt waits).
    ["panel resize handle added", wvJsCode.includes("cce-patch: drag-to-resize the sessions panel") &&
      !/(?:&&|\?)[\w$.]+\("div",\{className:"cce-sash"/.test(wvJsCode)],
    ["drafts kept per session", draftResult.count > 0],
    ...cssResults.flatMap((r) => r.checks),
  ];
  // A missing bridge is a missing file next to patch.ts, not a changed bundle: reported apart.
  const bridgeOk = bridgeFiles > 0 && existsSync(join(extDir, REMOTE_DIR, "bridge.js"));
  if (remote) {
    checks.push(
      ["remote bridge hook (extension.js)", extPatched.includes(`require("./${REMOTE_DIR}/bridge.js").attach(p)`)],
      ["remote bridge files", bridgeOk],
      ["Connection tab", connChecks.tab],
      ["Connection runtime attached", connChecks.attach],
    );
  }
  const failed = checks.filter(([, pass]) => !pass).map(([name]) => name);
  for (const [name, pass] of checks) console.log(`  ${pass ? "ok  " : "FAIL"} ${name}`);
  const shapeFailed = failed.length - (remote && !bridgeOk ? 1 : 0);
  if (shapeFailed > 0) {
    console.log(
      `\n  !! ${shapeFailed} check(s) failed — the extension bundle likely changed shape.\n` +
      `     Each FAIL above needs its patch function's anchors updated for this version\n` +
      `     (sidebar + resize handle: patchWebviewJs, dots: patchSessionStatusDots,\n` +
      `      selection: patchIncludeSelectionDefault / patchSelectionOptIn,\n` +
      `      drafts: patchDraftPersistence / patchComposerDraft,\n` +
      `      effort: patchExtensionEffortMax / patchDefaultEffortMax,\n` +
      `      stylesheets: patchWebviewCss / patchSessionsPanelCss / patchNewLookPanelCss` +
      (remote ? `,\n      phone remote: remote-bridge/install.ts).` : `).`)
    );
  }
  if (remote && !bridgeOk) {
    console.log(
      `\n  !! The bridge isn't in ${REMOTE_DIR}/ (remote-bridge/bridge.js missing or not copied): the Connection\n` +
      `     tab will say the bridge isn't running. Run the patch again from a complete checkout.`
    );
  }

  if (wvJsCount > 0) {
    writeWhole(webviewJs, wvJsCode);
    totalPatches += wvJsCount;
  } else {
    console.log("  No JS patches applied.");
  }

  for (const { file, patched, count } of cssResults) {
    if (count > 0) {
      writeWhole(file, patched);
      totalPatches += count;
    } else {
      console.log(`  No CSS patches applied to ${basename(file)}.`);
    }
  }

  if (totalPatches === 0) {
    console.log("\n  No patches were applied. The extension may have a different structure.");
    return { ok: false, checks, failed };
  }

  console.log(`\n  ${totalPatches} patch(es) applied.`);
  return { ok: true, checks, failed };
}

/**
 * `--revert`'s part outside the extensions: removing the bridge doesn't stop `tailscale serve`
 * (a window that served keeps the port published until it's turned off), and the state file
 * would turn remote access, or the Claude in Chrome switch, on again after a later patch. Open
 * windows keep the bridge until they reload, so the switch goes off first: they read it as each
 * prompt passes.
 */
async function revertRemoteAccess() {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Phone remote: Claude in Chrome switch, remote access and tailscale serve`);
  console.log("=".repeat(60));
  turnChromeAutoAcceptOff();
  await turnRemoteAccessOff();
}

/**
 * `--revert` stops the update gate (update-gate/) first: its next run would patch the reverted
 * editors again. Claude Code stays at the version the gate pinned.
 */
async function stopUpdateGate() {
  const stopped = agentInstalled() && uninstallAgent();
  // Loaded only here: the gate's modules import this file.
  const { releasePins } = await import("./update-gate/lib/release.ts");
  const released = releasePins();
  if (stopped) console.log("Update gate: LaunchAgent stopped and removed (bun run update-gate/update.ts install-agent starts it again).");
  if (released.length > 0) console.log(`Update gate: pin taken off (${released.join("; ")}): VS Code updates Claude Code by itself again.`);
  if (stopped || released.length > 0) console.log("");
}

async function patch(revert: boolean, commitButton: boolean, remote: boolean) {
  if (revert) await stopUpdateGate();
  let editors: { label: string; dir: string }[];
  try {
    editors = findAllExtensionDirs();
  } catch (error) {
    // No extension left to revert, but remote access may still be on.
    if (!revert) throw error;
    console.error(error instanceof Error ? error.message : error);
    await revertRemoteAccess();
    process.exit(1);
  }
  console.log(`Found ${editors.length} editor(s) with Claude Code:\n`);
  for (const { label, dir } of editors) {
    console.log(`  - ${label}: ${dir}`);
  }

  let successCount = 0;
  const failures: { label: string; failed: string[] }[] = [];
  for (const { label, dir } of editors) {
    const report = patchOne(dir, label, revert, remote);
    if (report.ok) successCount++;
    if (report.failed.length > 0) failures.push({ label, failed: report.failed });
  }

  // Whatever happened to the editors above.
  if (revert) await revertRemoteAccess();

  // The commit message button doesn't depend on the patches, so it goes in even when they fail.
  let buttonOk = true;
  if (commitButton) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`  Claude commit message button (claude-commit/)`);
    console.log("=".repeat(60) + "\n");
    buttonOk = installCommitButton({ only: editors.map((e) => e.label), uninstall: revert });
  }

  if (successCount === 0) {
    console.error("\nNo editors were successfully patched.");
    process.exit(1);
  }

  // Said again at the end, where it can't be missed: a FAIL in a long log went unnoticed for weeks.
  if (failures.length > 0) {
    console.log(`\n${"!".repeat(60)}`);
    console.log("  FAILED checks: these features are missing or broken until patch.ts is updated");
    for (const { label, failed } of failures) console.log(`  ${label}: ${failed.join(", ")}`);
    console.log("!".repeat(60));
    process.exitCode = 2;
  }

  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Done: ${successCount}/${editors.length} editor(s) ${revert ? "reverted" : "patched"}${failures.length > 0 ? ", with FAILED checks (see above)" : ""}.`);
  if (commitButton) console.log(`  Commit message button: ${buttonOk ? (revert ? "removed" : "installed") : "see the errors above"}.`);
  console.log("=".repeat(60));
  console.log("\nRestart each editor (Cmd+Shift+P → 'Reload Window') to apply.");
  if (commitButton && !revert) {
    console.log("The commit message button works right away from the \"Changes\" title bar; it moves into the");
    console.log("commit message box after the editor's next full restart (quit and reopen).");
  }
  if (remote && !revert) {
    console.log("The phone remote stays off until you click \"Connect with Tailscale\" in the sessions panel's Connection tab.");
  }
  if (!revert) console.log("To revert: bun run patch.ts --revert");
  if (!revert && !agentInstalled() && editors.some((e) => e.label.startsWith("VS Code"))) {
    console.log("To keep Claude Code from updating past what this patch supports: bun run update-gate/update.ts install-agent");
  }
}

// Only as the program (`bun run patch.ts`, `npx tsx patch.ts`): the tests import the patch functions.
// Bun and Node 24 say so in `import.meta.main`; elsewhere (tsx's CommonJS) the command line does.
const isProgram = (import.meta as { main?: boolean }).main ?? /(?:^|[\\/])patch\.ts$/.test(process.argv[1] ?? "");
if (isProgram) {
  const revert = process.argv.includes("--revert");
  // No top-level await: `npx tsx patch.ts` may run this file as CommonJS.
  patch(revert, !process.argv.includes("--no-commit-button"), !process.argv.includes("--no-remote")).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
