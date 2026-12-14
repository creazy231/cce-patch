import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../src/lib/protocol";
import { READ_CAP, forgetReadState, isNew, loadReadState, markAllSeen, markSeen, saveReadState, type ReadState } from "../src/lib/readstate";

class MemoryStorage {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

const session = (id: string, lastModified: number, state: SessionSummary["state"] = "idle"): SessionSummary => ({
  id,
  title: id,
  lastModified,
  state,
  live: false,
  pendingCount: 0,
});

describe("isNew", () => {
  test("nothing is new without a read state", () => {
    expect(isNew(session("s1", 10_000), null)).toBe(false);
  });

  test("new after the baseline, unless seen, with 2 s tolerance", () => {
    const fresh: ReadState = { baseline: 1_000, seen: {} };
    expect(isNew(session("s1", 3_000), fresh)).toBe(false);
    expect(isNew(session("s1", 3_001), fresh)).toBe(true);
    const seen: ReadState = { baseline: 1_000, seen: { s1: 10_000 } };
    expect(isNew(session("s1", 12_000), seen)).toBe(false);
    expect(isNew(session("s1", 12_001), seen)).toBe(true);
  });

  test("waiting and running are never new; the Mac's unread is", () => {
    const state: ReadState = { baseline: 0, seen: {} };
    expect(isNew(session("s1", 99_999, "waiting"), state)).toBe(false);
    expect(isNew(session("s1", 99_999, "running"), state)).toBe(false);
    expect(isNew(session("s1", 99_999, "unread"), state)).toBe(true);
  });
});

describe("markSeen", () => {
  test("keeps the larger time and returns the same object when unchanged", () => {
    const state: ReadState = { baseline: 0, seen: { s1: 5_000 } };
    expect(markSeen(state, "s1", 4_000)).toBe(state);
    expect(markSeen(state, "s1", 5_000)).toBe(state);
    const later = markSeen(state, "s1", 6_000);
    expect(later).not.toBe(state);
    expect(later.seen).toEqual({ s1: 6_000 });
    expect(state.seen).toEqual({ s1: 5_000 });
    expect(markSeen(state, "s2", 1).seen).toEqual({ s1: 5_000, s2: 1 });
  });
});

describe("markAllSeen", () => {
  const newOnes = (sessions: SessionSummary[], state: ReadState) => sessions.filter((s) => isNew(s, state)).map((s) => s.id);

  test("nothing listed is new after it; later activity is new again", () => {
    const state: ReadState = { baseline: 1_000, seen: { s1: 5_000 } };
    const listed = [session("s1", 20_000), session("s2", 30_000), session("s3", 40_000, "running")];
    expect(newOnes(listed, state)).toEqual(["s1", "s2"]);
    const read = markAllSeen(state, listed, 30_000);
    expect(newOnes(listed, read)).toEqual([]);
    expect(isNew(session("s1", 32_000), read)).toBe(false); // within the tolerance
    expect(isNew(session("s1", 32_001), read)).toBe(true);
    expect(isNew(session("s3", 40_000), read)).toBe(false); // finished with nothing after what was listed
    expect(isNew(session("s3", 42_001), read)).toBe(true);
  });

  test("a session listed with activity past `at` (the Mac's clock ahead of the estimate) is read up to it", () => {
    const read = markAllSeen({ baseline: 0, seen: {} }, [session("s1", 50_000)], 30_000);
    expect(isNew(session("s1", 50_000), read)).toBe(false);
    expect(isNew(session("s1", 52_001), read)).toBe(true);
  });

  test("sessions not listed (their window closed) with activity before `at` aren't new when they come back", () => {
    const read = markAllSeen({ baseline: 1_000, seen: { gone: 2_000 } }, [], 30_000);
    expect(isNew(session("gone", 25_000), read)).toBe(false);
    expect(isNew(session("other", 25_000), read)).toBe(false);
  });

  test("the baseline moves up: seen times it covers go, later ones stay, the old state is untouched", () => {
    const state: ReadState = { baseline: 1_000, seen: { old: 2_000, later: 40_000 } };
    expect(markAllSeen(state, [], 30_000)).toEqual({ baseline: 30_000, seen: { later: 40_000 } });
    expect(state).toEqual({ baseline: 1_000, seen: { old: 2_000, later: 40_000 } });
  });

  test("the same object when nothing changes; with no time to mark up to, the baseline stays", () => {
    const state: ReadState = { baseline: 30_000, seen: { s1: 40_000 } };
    expect(markAllSeen(state, [session("s1", 35_000), session("s2", 29_000)], 20_000)).toBe(state);
    expect(markAllSeen(state, [session("s2", 45_000)], -Infinity)).toEqual({ baseline: 30_000, seen: { s1: 40_000, s2: 45_000 } });
    expect(markAllSeen(state, [], Number.NaN)).toBe(state);
  });
});

describe("storage", () => {
  test("save keeps the 500 most recently seen", () => {
    const storage = new MemoryStorage();
    const seen: Record<string, number> = {};
    for (let i = 0; i < 600; i++) seen[`s${i}`] = i;
    saveReadState("mac", { baseline: 7, seen }, storage);
    const loaded = loadReadState("mac", storage)!;
    expect(loaded.baseline).toBe(99); // past the newest session it let go (see the next test)
    expect(Object.keys(loaded.seen)).toHaveLength(READ_CAP);
    expect(loaded.seen.s99).toBeUndefined();
    expect(loaded.seen.s100).toBe(100);
    expect(loaded.seen.s599).toBe(599);
  });

  test("sessions let go at the cap don't turn new again: the baseline moves past them", () => {
    const storage = new MemoryStorage();
    const seen: Record<string, number> = {};
    for (let i = 0; i < 600; i++) seen[`s${i}`] = i * 1_000;
    const state: ReadState = { baseline: 0, seen };
    const quiet = session("s50", 50_000); // read at 50 000, nothing happened since
    expect(isNew(quiet, state)).toBe(false);
    saveReadState("mac", state, storage);
    const loaded = loadReadState("mac", storage)!;
    expect(loaded.seen.s50).toBeUndefined();
    expect(loaded.baseline).toBe(99_000);
    expect(isNew(quiet, loaded)).toBe(false);
  });

  test("load ignores foreign data; forget removes it", () => {
    const storage = new MemoryStorage();
    storage.setItem("cce-remote:read:mac", "{nope");
    expect(loadReadState("mac", storage)).toBeNull();
    storage.setItem("cce-remote:read:mac", JSON.stringify({ baseline: "x", seen: {} }));
    expect(loadReadState("mac", storage)).toBeNull();
    storage.setItem("cce-remote:read:mac", JSON.stringify({ baseline: 5, seen: { a: 1, b: "x", c: null } }));
    expect(loadReadState("mac", storage)).toEqual({ baseline: 5, seen: { a: 1 } });
    expect(loadReadState("other", storage)).toBeNull();
    forgetReadState("mac", storage);
    expect(storage.getItem("cce-remote:read:mac")).toBeNull();
  });

  test("a storage that throws", () => {
    const storage = {
      getItem(): string | null {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
      removeItem() {
        throw new Error("denied");
      },
    };
    expect(loadReadState("mac", storage)).toBeNull();
    expect(() => saveReadState("mac", { baseline: 1, seen: {} }, storage)).not.toThrow();
    expect(() => forgetReadState("mac", storage)).not.toThrow();
  });
});
