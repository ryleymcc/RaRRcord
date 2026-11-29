import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { api } from "../worker/ra.ts";
import { advance, apply, findSong, isKnownCommand, isoDuration, parseCommand, searchSongs, videoId } from "../worker/music.ts";

test("commands parse with or without quotes", () => {
  assert.deepEqual(parseCommand('/play "never gonna give you up"'), { kind: "play", query: "never gonna give you up" });
  assert.deepEqual(parseCommand("/play  lofi beats "), { kind: "play", query: "lofi beats" });
  assert.deepEqual(parseCommand("/PAUSE"), { kind: "pause" });
  assert.deepEqual(parseCommand("/unpause"), { kind: "unpause" });
  assert.deepEqual(parseCommand("/resume"), { kind: "unpause" });
  assert.deepEqual(parseCommand("/skip"), { kind: "skip" });
  assert.deepEqual(parseCommand("/dance"), { kind: "help" });
  assert.deepEqual(parseCommand("/p lofi"), { kind: "play", query: "lofi" });
  assert.deepEqual(parseCommand("/next"), { kind: "skip" });
  assert.equal(isKnownCommand("/play x"), true);
  assert.equal(isKnownCommand("/shrug"), false);
  assert.equal(parseCommand("play something"), null);
});

test("links, durations and the queue clock", () => {
  for (const link of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1", "https://youtu.be/dQw4w9WgXcQ", "https://youtube.com/shorts/dQw4w9WgXcQ", "https://music.youtube.com/watch?v=dQw4w9WgXcQ"])
    assert.equal(videoId(link), "dQw4w9WgXcQ");
  assert.equal(videoId("https://evil.example/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(isoDuration("PT3M33S"), 213000);
  assert.equal(isoDuration("PT1H2M"), 3720000);
  const a = { id: "aaaaaaaaaaa", title: "A", duration: 10000, by: "x" }, b = { id: "bbbbbbbbbbb", title: "B", duration: 20000, by: "x" };
  let state = apply({ queue: [], started: 0, paused: null }, { kind: "play", query: "a" }, 1000, a).state;
  state = apply(state, { kind: "play", query: "b" }, 2000, b).state;
  assert.equal(state.queue.length, 2);
  // A finishes at 11 s, so at 15 s B has been playing for 4 s.
  const later = advance(state, 15000);
  assert.equal(later.queue[0].id, "bbbbbbbbbbb");
  assert.equal(15000 - later.started, 4000);
  // Paused songs never run out.
  const paused = apply(state, { kind: "pause" }, 5000).state;
  assert.equal(paused.paused, 4000);
  assert.equal(advance(paused, 999999).queue.length, 2);
  const resumed = apply(paused, { kind: "unpause" }, 50000).state;
  assert.equal(resumed.started, 46000);
  assert.equal(apply(resumed, { kind: "skip" }, 51000).state.queue[0].id, "bbbbbbbbbbb");
  assert.equal(apply({ queue: [], started: 0, paused: null }, { kind: "skip" }, 1).reply, "Nothing is playing.");
});

const calls = [];
const youtube = async url => {
  const u = new URL(url);
  calls.push(u.pathname);
  if (u.pathname.endsWith("/search")) return Response.json({ items: [
    { id: { videoId: "dQw4w9WgXcQ" }, snippet: { title: "Rick Astley - Never Gonna Give You Up", channelTitle: "Rick Astley", liveBroadcastContent: "none" } },
    { id: { videoId: "xxxxxxxxxxx" }, snippet: { title: "Blocked &amp; gone", channelTitle: "Someone", liveBroadcastContent: "none" } },
    { id: { videoId: "yyyyyyyyyyy" }, snippet: { title: "Lofi radio", channelTitle: "Lofi Girl", liveBroadcastContent: "live" } },
  ] });
  if (u.pathname.endsWith("/videos")) {
    const ids = u.searchParams.get("id").split(",");
    if (ids.length > 1) return Response.json({ items: [
      { id: "dQw4w9WgXcQ", contentDetails: { duration: "PT3M33S" }, status: { embeddable: true } },
      { id: "xxxxxxxxxxx", contentDetails: { duration: "PT1M" }, status: { embeddable: false } },
      { id: "yyyyyyyyyyy", contentDetails: { duration: "P0D" }, status: { embeddable: true } },
    ] });
    return Response.json({ items: [{ snippet: { title: "Rick Astley - Never Gonna Give You Up", liveBroadcastContent: "none" }, contentDetails: { duration: "PT3M33S" }, status: { embeddable: true } }] });
  }
  if (u.pathname === "/oembed") return Response.json({ title: "Linked **song**" });
  return new Response(null, { status: 404 });
};

test("search lists embeddable videos with their lengths", async () => {
  assert.deepEqual(await searchSongs("never gonna", "KEY", youtube), [
    { id: "dQw4w9WgXcQ", title: "Rick Astley - Never Gonna Give You Up", channel: "Rick Astley", duration: 213000, live: false },
    { id: "yyyyyyyyyyy", title: "Lofi radio", channel: "Lofi Girl", duration: 0, live: true },
  ]);
  assert.match(await searchSongs("x", "KEY", async () => new Response(null, { status: 403 })), /daily search limit/);
});

test("song lookup by name needs a key; links work without one", async () => {
  const found = await findSong("never gonna", "Sam", "KEY", youtube);
  assert.deepEqual(found, { id: "dQw4w9WgXcQ", title: "Rick Astley - Never Gonna Give You Up", duration: 213000, by: "Sam" });
  assert.match(await findSong("never gonna", "Sam", undefined, youtube), /Paste a YouTube link/);
  assert.deepEqual(await findSong("https://youtu.be/dQw4w9WgXcQ", "Sam", undefined, youtube), { id: "dQw4w9WgXcQ", title: "Linked song", duration: 0, by: "Sam" });
});

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../drizzle/", import.meta.url);
  for (const file of readdirSync(migrations).filter(n => n.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  const DB = {
    prepare(query) {
      const statement = sqlite.prepare(query);
      return { bind(...args) { return {
        first: async () => statement.get(...args) ?? null,
        all: async () => ({ results: statement.all(...args) }),
        run: async () => ({ meta: { changes: Number(statement.run(...args).changes) } }),
        rows: () => statement.all(...args),
      }; } };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try { const result = statements.map(s => ({ results: s.rows() })); sqlite.exec("COMMIT"); return result; }
      catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    },
  };
  const env = { DB, RARRCORD_OWNER_EMAIL: "owner@example.test", YOUTUBE_API_KEY: "KEY" };
  const visitor = id => {
    let cookie = "";
    return async (path, input, expect = 200) => {
      const headers = new Headers({ "x-rarrcord-user-id": id, "x-rarrcord-user-email": id + "@example.test" });
      if (cookie) headers.set("cookie", cookie);
      if (input !== undefined) { headers.set("origin", "https://ra.example"); headers.set("content-type", "application/json"); }
      const response = await api(new Request("https://ra.example/api/ra/" + path, { method: input === undefined ? "GET" : "POST", headers, body: input === undefined ? undefined : JSON.stringify(input) }), env);
      const received = response.headers.get("set-cookie");
      if (received) cookie = received.split(";")[0];
      const body = await response.json();
      assert.equal(response.status, expect, path + " returned " + JSON.stringify(body));
      return body;
    };
  };
  return { sqlite, visitor, env };
}

test("the Music Bot channel drives the Rarr Lounge queue through the API", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = youtube;
  try {
    const { sqlite, visitor } = fixture();
    const owner = visitor("owner");
    await owner("enroll", { username: "owner", name: "Owner" });
    const { id: bot } = await owner("admin", { action: "channel", server: "community", name: "Music Bot", kind: "text", category: "Stonks" });
    const { id: lounge } = await owner("admin", { action: "channel", server: "community", name: "Rarr Lounge", kind: "voice" });
    const last = async () => (await owner("history?channel=" + bot)).messages.at(-1);

    await owner("message", { channel: bot, text: '/play "never gonna give you up"' });
    let reply = await last();
    assert.equal(reply.uid, "bot:music");
    assert.equal(reply.name, "Music Bot");
    assert.match(reply.body, /Now playing \*\*Rick Astley - Never Gonna Give You Up\*\* \(3:33\)/);
    let { music } = await owner("music?channel=" + lounge);
    assert.equal(music.playing, true);
    assert.equal(music.queue[0].id, "dQw4w9WgXcQ");

    await owner("message", { channel: bot, text: "/play https://youtu.be/dQw4w9WgXcQ" });
    assert.match((await last()).body, /Queued .* at position 1/);
    await owner("message", { channel: bot, text: "/pause" });
    assert.match((await last()).body, /Paused/);
    assert.equal((await owner("music?channel=" + lounge)).music.playing, false);
    await owner("message", { channel: bot, text: "/unpause" });
    assert.equal((await owner("music?channel=" + lounge)).music.playing, true);
    await owner("message", { channel: bot, text: "/skip" });
    assert.match((await last()).body, /Skipped .* Now playing/);
    ({ music } = await owner("music?channel=" + lounge));
    assert.equal(music.total, 1);

    // An early "ended" report is ignored while a song of known length still has time to run…
    await owner("music", { channel: lounge, action: "ended", video: "dQw4w9WgXcQ" });
    assert.equal((await owner("music?channel=" + lounge)).music.total, 1);
    // …and once its 3:33 has passed, the queue moves on by itself.
    sqlite.prepare("UPDATE music SET started=started-214000").run();
    assert.equal((await owner("music?channel=" + lounge)).music.total, 0);
    // A song of unknown length (a link added without an API key) waits for a player to report the end.
    sqlite.prepare("UPDATE music SET queue=?,started=?,paused=NULL").run(JSON.stringify([{ id: "dQw4w9WgXcQ", title: "Live", duration: 0, by: "Owner" }]), Date.now() - 1000);
    assert.equal((await owner("music?channel=" + lounge)).music.total, 1);
    await owner("music", { channel: lounge, action: "ended", video: "dQw4w9WgXcQ" });
    assert.equal((await owner("music?channel=" + lounge)).music.total, 0);

    // Ordinary chat in the channel and commands elsewhere are left alone.
    await owner("message", { channel: bot, text: "nice song" });
    assert.equal((await last()).uid, "owner");
    await owner("message", { channel: "general", text: "/shrug" });
    assert.equal((await owner("history?channel=general")).messages.at(-1).uid, "owner");
    // Outside Music Bot, /play needs you to be in a voice room…
    await owner("message", { channel: "general", text: "/play something" });
    assert.match((await owner("history?channel=general")).messages.at(-1).body, /Join a voice room first/);
    // The bot isn't listed as a member.
    assert.ok(!(await owner("admin")).users.some(u => u.id === "bot:music"));
    assert.ok(!(await owner("workspace")).people.some(p => p.id === "bot:music"));
    assert.equal(sqlite.prepare("SELECT count(*) n FROM music").get().n, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("/play in any channel plays in your voice room, and suggestions are cached", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = youtube;
  try {
    const { sqlite, visitor, env } = fixture();
    const owner = visitor("owner");
    await owner("enroll", { username: "owner", name: "Owner" });
    await owner("voice", { action: "join", channel: "gaming", peer: crypto.randomUUID() });
    await owner("message", { channel: "general", text: "/play never gonna" });
    assert.match((await owner("history?channel=general")).messages.at(-1).body, /Now playing \*\*Rick Astley/);
    assert.equal((await owner("music?channel=gaming")).music.queue[0].id, "dQw4w9WgXcQ");

    // Typing the same words again (any case or spacing) reuses the cached search.
    calls.length = 0;
    const { results, configured } = await owner("musicsearch?q=" + encodeURIComponent("Never   GONNA"));
    assert.equal(configured, true);
    assert.deepEqual(results.map(r => r.id), ["dQw4w9WgXcQ", "yyyyyyyyyyy"]);
    assert.deepEqual(calls, []);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM music_search").get().n, 1);
    // A link resolves to its one video; without a key, names say search isn't set up.
    assert.equal((await owner("musicsearch?q=" + encodeURIComponent("https://youtu.be/dQw4w9WgXcQ"))).results[0].id, "dQw4w9WgXcQ");
    delete env.YOUTUBE_API_KEY;
    assert.deepEqual(await owner("musicsearch?q=lofi"), { configured: false, results: [] });
  } finally {
    globalThis.fetch = realFetch;
  }
});
