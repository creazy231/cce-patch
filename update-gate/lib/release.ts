/**
 * Taking the gate away (`uninstall-agent`, `patch.ts --revert`): the pins it set come off, so VS
 * Code updates Claude Code by itself again, as before the gate. A pin someone else set ("Install
 * Specific Version…", a VSIX) stays. No Bun-only API here: `patch.ts --revert` may run on Node.
 */
import { existsSync } from "fs";
import { gatedEditors, installed, unpinInstalled, type GatedEditor } from "./editors.ts";
import { pinOf } from "./gate.ts";
import { loadState, saveState, stateFile } from "./state.ts";

/** Takes the gate's pins off; returns what it unpinned ("VS Code Insiders: Claude Code 2.1.341"). */
export function releasePins(editors: GatedEditor[] = gatedEditors()): string[] {
  if (!existsSync(stateFile())) return [];
  const state = loadState();
  const released: string[] = [];
  let changed = false;
  for (const e of editors) {
    const st = state.editors[e.label];
    if (!st) continue;
    // The gate's pin, as the gate itself tells it (also one a stopped run didn't get to write down).
    const inst = installed(e);
    if (inst && pinOf(inst, st) === "gate" && unpinInstalled(e, inst.dir)) released.push(`${e.label}: Claude Code ${inst.version}`);
    if (st.pinnedDir) {
      delete st.pinnedDir;
      changed = true;
    }
  }
  if (changed) saveState(state);
  return released;
}
