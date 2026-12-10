import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api, TOKEN_CHECK_ATTEMPTS } from "./runtime.ts";

/**
 * `token_check_unavailable` is the server saying it could not fetch the organization plane's keys
 * and so checked nothing and ran nothing. The CLI waits as told and sends the request again; it
 * does not tell the person their token was refused.
 */
const EXP = Math.floor(Date.now() / 1000) + 3600;
const TOKEN = `e30.${Buffer.from(JSON.stringify({ sub: "prn_human", principalKind: "human", exp: EXP })).toString("base64url")}.sig`;

class ExitSignal extends Error {}

const unavailable = (retryAfter = "2") =>
  new Response(JSON.stringify({ error: "token_check_unavailable", message: "retry shortly" }), { status: 503, headers: { "Retry-After": retryAfter } });
const ok = () => new Response(JSON.stringify({ boards: [] }), { status: 200 });

let home: string;
let stderr: string[];
let timer: MockInstance<typeof setTimeout>;

/** Run `api` to the end, letting every wait it asks for pass; resolves to its value or what it threw. */
async function settle(): Promise<unknown> {
  const done = api("/v1/boards").catch((e: unknown) => e);
  for (let i = 0; i < TOKEN_CHECK_ATTEMPTS; i++) await vi.advanceTimersByTimeAsync(10_000);
  return done;
}

/** The waits `api` asked for, in milliseconds. */
const sleeps = () => timer.mock.calls.map((call) => call[1]);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "supi-runtime-"));
  stderr = [];
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("SUPERPIPELINE_TOKEN", TOKEN);
  vi.stubEnv("AGENTPOD_TOKEN", "");
  vi.stubEnv("SUPERPIPELINE_AGENT_TOKEN", "");
  vi.stubEnv("SUPERPIPELINE_AGENT_TOKEN_FILE", "");
  vi.stubEnv("SUPERPIPELINE_URL", "https://work.example");
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  timer = vi.spyOn(globalThis, "setTimeout");
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new ExitSignal();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("api() and token_check_unavailable", () => {
  it("waits the Retry-After and sends the request again", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    expect(await settle()).toEqual({ boards: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleeps()).toEqual([2000]);
  });

  it("gives up after a bounded number of tries, and does not call the token refused", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => unavailable());
    vi.stubGlobal("fetch", fetch);
    expect(await settle()).toBeInstanceOf(ExitSignal);
    expect(fetch).toHaveBeenCalledTimes(TOKEN_CHECK_ATTEMPTS);
    const said = stderr.join("");
    expect(said).toContain("could not check that token");
    expect(said).not.toContain("did not accept");
  });

  it("caps a long Retry-After", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(unavailable("600")).mockResolvedValueOnce(ok()));
    await settle();
    expect(sleeps()).toEqual([10_000]);
  });

  it("does not retry any other 503", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response("overloaded", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    expect(await settle()).toBeInstanceOf(ExitSignal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(stderr.join("")).toContain("superpipeline returned 503");
  });

  it("still says a 401 is a refused token", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("", { status: 401 })));
    expect(await settle()).toBeInstanceOf(ExitSignal);
    expect(stderr.join("")).toContain("did not accept that token (401)");
  });
});
