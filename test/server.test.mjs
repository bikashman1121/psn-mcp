import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Session, parseNpsso } from "../dist/auth.js";
import { createServer } from "../dist/server.js";

const NPSSO = "a1B2".repeat(16);
const grant = (n = 1) => ({
  accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresIn: 3600, refreshTokenExpiresIn: 5184000,
});
const tempDir = () => mkdtemp(join(tmpdir(), "psn-mcp-"));

function fakeApi(overrides = {}) {
  return {
    exchangeNpssoForAccessCode: async () => "code",
    exchangeAccessCodeForAuthTokens: async () => grant(),
    exchangeRefreshTokenForAuthTokens: async () => grant(2),
    getUserTrophyProfileSummary: async () => ({ accountId: "111", trophyLevel: "300" }),
    getProfileFromUserName: async () => ({ profile: { accountId: "222" } }),
    getProfileFromAccountId: async (_auth, id) => {
      if (id === "bad") throw new Error("private");
      return { onlineId: `player-${id}`, isPlus: true, avatars: [] };
    },
    getBasicPresence: async () => { throw new Error("private"); },
    getUserFriendsAccountIds: async () => ({ friends: ["1", "bad", "3"], totalItemCount: 3 }),
    getTitleTrophies: async () => ({
      totalItemCount: 2,
      trophies: [
        { trophyId: 0, trophyType: "gold", trophyHidden: true, trophyName: "Spoiler", trophyDetail: "Boss dies" },
        { trophyId: 1, trophyType: "bronze", trophyHidden: false, trophyName: "Start", trophyDetail: "Begin" },
      ],
    }),
    getUserTrophiesEarnedForTitle: async () => ({
      trophies: [{ trophyId: 0, earned: false, trophyRare: 0 }, { trophyId: 1, earned: true, trophyRare: 3 }],
    }),
    ...overrides,
  };
}

async function connect(t, api = fakeApi()) {
  const dir = await tempDir();
  const { server, login } = createServer(api, dir);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { login.cancel(); await client.close(); });
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { call, dir };
}

const submit = (url, npsso, headers = {}) =>
  fetch(url, { method: "POST", body: new URLSearchParams({ npsso }), headers });

async function signedIn(t, api) {
  const ctx = await connect(t, api);
  const { url } = await ctx.call("psn_begin_login");
  assert.equal((await submit(url, NPSSO)).status, 200);
  return ctx;
}

test("sign-in works end to end, stores tokens privately, and logout removes them", async (t) => {
  const { call, dir } = await connect(t);
  assert.match((await call("psn_get_trophy_summary")).error, /psn_begin_login/);

  const { url } = await call("psn_begin_login");
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/login\/.{32}$/);
  assert.equal((await call("psn_begin_login")).url, url);
  assert.match(await (await fetch(url)).text(), /NPSSO token/);

  assert.equal((await submit(url, JSON.stringify({ npsso: NPSSO }))).status, 200);
  assert.deepEqual(await call("psn_login_status"), { signedIn: true, signInPageOpen: false });
  await assert.rejects(fetch(url));

  const file = join(dir, "tokens.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(file, "utf8")).includes(NPSSO));

  await call("psn_logout");
  await assert.rejects(stat(file));
  assert.match((await call("psn_get_trophy_summary")).error, /Not signed in/);
});

test("the sign-in page refuses foreign origins, hosts, paths and bad input", async (t) => {
  const { call } = await connect(t);
  const { url } = await call("psn_begin_login");
  assert.equal((await submit(url, NPSSO, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await submit(url, "short")).status, 400);
  assert.equal((await submit(url, "a".repeat(9000))).status, 413);
  assert.equal((await fetch(new URL("/login/guess", url))).status, 404);
  const rebound = await new Promise((resolve, reject) =>
    http.get(url, { headers: { Host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject));
  assert.equal(rebound, 404);
  assert.equal((await call("psn_login_status")).signedIn, false);
});

test("a refused token exchange is not saved as a session", async (t) => {
  const { call } = await connect(t, fakeApi({ exchangeAccessCodeForAuthTokens: async () => ({}) }));
  const { url } = await call("psn_begin_login");
  assert.equal((await submit(url, NPSSO)).status, 502);
  assert.deepEqual(await call("psn_login_status"), { signedIn: false, signInPageOpen: true });
});

test("parseNpsso rejects header injection", () => {
  assert.equal(parseNpsso(` ${NPSSO}\n`), NPSSO);
  for (const bad of ["", "{", "{}", '{"npsso":5}', `${NPSSO}; x=1`, `a\r\nX: 1`]) assert.throws(() => parseNpsso(bad));
});

const expired = async () => {
  const dir = await tempDir();
  await writeFile(join(dir, "tokens.json"), JSON.stringify({
    accessToken: "old", accessExpiresAt: 1, refreshToken: "r", refreshExpiresAt: Date.now() + 1e6,
  }));
  return dir;
};

test("concurrent calls share one refresh", async () => {
  let refreshes = 0;
  const session = new Session(fakeApi({
    exchangeRefreshTokenForAuthTokens: async () => { refreshes++; return grant(2); },
  }), await expired());
  assert.deepEqual(await Promise.all([session.accessToken(), session.accessToken()]), ["access-2", "access-2"]);
  assert.equal(refreshes, 1);
});

test("a refused refresh asks for sign-in, and signing out during a refresh sticks", async () => {
  const refused = new Session(fakeApi({ exchangeRefreshTokenForAuthTokens: async () => ({}) }), await expired());
  await assert.rejects(refused.accessToken(), /psn_begin_login/);

  let answer;
  let started;
  const refreshStarted = new Promise((resolve) => { started = resolve; });
  const session = new Session(fakeApi({
    exchangeRefreshTokenForAuthTokens: () => new Promise((resolve) => { answer = resolve; started(); }),
  }), await expired());
  const pending = session.accessToken();
  await refreshStarted;
  await session.signOut();
  answer(grant(2));
  await assert.rejects(pending, /Not signed in/);
  assert.equal(await session.isSignedIn(), false);
});

test("private presence and private friends do not fail the whole result", async (t) => {
  const { call } = await signedIn(t);
  const profile = await call("psn_get_profile");
  assert.equal(profile.onlineId, "player-111");
  assert.equal(profile.presence, "unavailable");
  const { friends } = await call("psn_list_friends");
  assert.deepEqual(friends.map((f) => f.onlineId ?? f.error), ["player-1", "profile unavailable", "player-3"]);
});

test("hidden unearned trophies stay hidden unless asked for", async (t) => {
  const { call } = await signedIn(t);
  const args = { np_communication_id: "NPWR20188_00", np_service_name: "trophy2" };
  const { trophies } = await call("psn_list_trophies", args);
  assert.equal(trophies[0].name, undefined);
  assert.equal(trophies[0].rarity, "ultra rare");
  assert.equal(trophies[1].name, "Start");
  assert.equal((await call("psn_list_trophies", { ...args, show_hidden: true })).trophies[0].name, "Spoiler");
});

test("the built program speaks MCP over stdio", async (t) => {
  const client = new Client({ name: "test", version: "0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"], env: { PSN_MCP_HOME: await tempDir() }, stderr: "ignore",
  }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 9);
  const result = await client.callTool({ name: "psn_begin_login", arguments: {} });
  assert.equal((await fetch(JSON.parse(result.content[0].text).url)).status, 200);
});
