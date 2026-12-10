import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { zip } from "../../claude-commit/install.ts";
import { downloadVsix, latestVersion, pickLatest, satisfiesEngine, vsixManifest } from "../lib/marketplace.ts";
import query from "./fixtures/query.json";

const enc = (s: string) => new TextEncoder().encode(s);
const vsixBytes = (manifest: object) =>
  zip([
    ["extension/package.json", enc(JSON.stringify(manifest))],
    ["extension/extension.js", enc("module.exports={}")],
  ]);
const claude = (version: string) => ({ publisher: "Anthropic", name: "claude-code", version });

describe("satisfiesEngine", () => {
  test("caret, >= and * ranges against an Insiders version", () => {
    expect(satisfiesEngine("^1.94.0", "1.151.0-insider")).toBe(true);
    expect(satisfiesEngine("^1.200.0", "1.151.0")).toBe(false);
    expect(satisfiesEngine("^2.0.0", "1.151.0")).toBe(false);
    expect(satisfiesEngine(">=1.151.0", "1.151.0-insider")).toBe(true);
    expect(satisfiesEngine(">=1.152.0", "1.151.0")).toBe(false);
    expect(satisfiesEngine("*", "1.0.0")).toBe(true);
  });

  test("no range or an unknown one doesn't block an update", () => {
    expect(satisfiesEngine(undefined, "1.151.0")).toBe(true);
    expect(satisfiesEngine("~1.94", "1.151.0")).toBe(true);
    expect(satisfiesEngine("^1.94.0", "")).toBe(true);
  });
});

describe("pickLatest", () => {
  test("skips pre-releases, other platforms and engines the editor is too old for", () => {
    expect(pickLatest(query, "darwin-arm64", "1.151.0-insider")).toEqual({ version: "2.1.341", engine: "^1.94.0" });
  });

  test("a new enough editor takes the newest", () => {
    expect(pickLatest(query, "darwin-arm64", "1.200.0")?.version).toBe("2.1.343");
  });

  test("nothing for an unknown platform or a malformed answer", () => {
    expect(pickLatest(query, "win32-arm64", "1.151.0")).toBeUndefined();
    expect(pickLatest({ results: [] }, "darwin-arm64", "1.151.0")).toBeUndefined();
    expect(pickLatest("nonsense", "darwin-arm64", "1.151.0")).toBeUndefined();
  });

  test("a version without a target platform counts for every platform", () => {
    const universal = { results: [{ extensions: [{ versions: [{ version: "3.0.0", properties: [] }] }] }] };
    expect(pickLatest(universal, "darwin-arm64", "1.151.0")?.version).toBe("3.0.0");
  });
});

describe("latestVersion", () => {
  test("posts the extension query and reads the answer", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fake = (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify(query));
    }) as unknown as typeof fetch;
    expect(await latestVersion("darwin-arm64", "1.151.0", fake)).toEqual({ version: "2.1.341", engine: "^1.94.0" });
    expect(seen!.url).toBe("https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery");
    expect((seen!.init!.headers as Record<string, string>).Accept).toBe("application/json;api-version=7.2-preview.1");
    expect(JSON.parse(String(seen!.init!.body)).flags).toBe(17);
  });

  test("an HTTP error throws", async () => {
    const fake = (async () => new Response("busy", { status: 429 })) as unknown as typeof fetch;
    await expect(latestVersion("darwin-arm64", "1.151.0", fake)).rejects.toThrow("429");
  });
});

describe("downloadVsix", () => {
  let dir = "";
  let server: ReturnType<typeof Bun.serve> | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cce-vsix-"));
  });
  afterEach(() => {
    server?.stop(true);
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  const serve = (body: Uint8Array, headers: Record<string, string> = {}) => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(new Blob([body as Uint8Array<ArrayBuffer>]), { headers }) });
    const urls: string[] = [];
    const fetchFn = ((url: string) => {
      urls.push(url);
      return fetch(`http://127.0.0.1:${server!.port}/`);
    }) as unknown as typeof fetch;
    return { fetchFn, urls };
  };

  test("writes the VSIX only once it is valid, under the gallery's name", async () => {
    const { fetchFn, urls } = serve(vsixBytes(claude("2.1.342")));
    const path = await downloadVsix("2.1.342", "darwin-arm64", dir, fetchFn);
    expect(basename(path)).toBe("anthropic.claude-code-2.1.342-darwin-arm64.vsix");
    expect(readdirSync(dir)).toEqual([basename(path)]);
    expect(urls[0]).toBe(
      "https://marketplace.visualstudio.com/_apis/public/gallery/publishers/anthropic/vsextensions/claude-code/2.1.342/vspackage?targetPlatform=darwin-arm64",
    );
    expect(vsixManifest(path)).toEqual({ publisher: "Anthropic", name: "claude-code", version: "2.1.342" });
  });

  test("a download that breaks off leaves no file", async () => {
    const whole = vsixBytes(claude("2.1.342"));
    const { fetchFn } = serve(whole.subarray(0, Math.floor(whole.length / 2)));
    await expect(downloadVsix("2.1.342", "darwin-arm64", dir, fetchFn)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a VSIX of another version or extension is rejected", async () => {
    const { fetchFn } = serve(vsixBytes(claude("2.1.341")));
    await expect(downloadVsix("2.1.342", "darwin-arm64", dir, fetchFn)).rejects.toThrow("2.1.341");
    expect(readdirSync(dir)).toEqual([]);
    server!.stop(true);
    const other = serve(vsixBytes({ publisher: "someone", name: "claude-code", version: "2.1.342" }));
    await expect(downloadVsix("2.1.342", "darwin-arm64", dir, other.fetchFn)).rejects.toThrow("someone");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a valid file already there is reused, a broken one replaced", async () => {
    const { fetchFn, urls } = serve(vsixBytes(claude("2.1.342")));
    const path = await downloadVsix("2.1.342", "darwin-arm64", dir, fetchFn);
    await downloadVsix("2.1.342", "darwin-arm64", dir, fetchFn);
    expect(urls.length).toBe(1);
    writeFileSync(path, "garbage");
    await downloadVsix("2.1.342", "darwin-arm64", dir, fetchFn);
    expect(urls.length).toBe(2);
    expect(vsixManifest(path).version).toBe("2.1.342");
  });
});
