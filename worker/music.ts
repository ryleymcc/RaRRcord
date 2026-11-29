// The music bot. Commands typed in the "Music Bot" text channel control a shared queue for the
// "Rarr Lounge" voice room of the same server. Nothing is downloaded: every listener's browser plays
// the song in an embedded YouTube player, kept in step from the state stored here.

// The hyphen keeps the username out of reach of people, whose usernames are letters, numbers and _.
export const MUSIC_BOT = { id: "bot:music", username: "music-bot", name: "Music Bot" };
// Channel names are compared without case, spaces or punctuation, so "music-bot" also counts.
export const MUSIC_TEXT_CHANNEL = "musicbot";
export const MUSIC_VOICE_ROOM = "rarrlounge";
export const MAX_QUEUE = 50;

export const simpleName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export type Song = { id: string; title: string; duration: number; by: string };
// started: when the current song would have been at 0:00 (ms since the epoch) while playing.
// paused: the position (ms) it is held at, or null while playing.
export type MusicState = { queue: Song[]; started: number; paused: number | null };

export type Command =
  | { kind: "play"; query: string }
  | { kind: "pause" | "unpause" | "skip" | "queue" | "help" };

// Commands the bot answers outside the Music Bot channel. Anything else starting with "/" is left
// alone there, so chat like "/shrug" doesn't get a help message.
const KNOWN = new Set(["play", "p", "pause", "unpause", "resume", "skip", "next", "queue", "q", "np", "music"]);
export const isKnownCommand = (text: string) => KNOWN.has(text.trim().match(/^\/(\w+)/)?.[1]?.toLowerCase() ?? "");

export function parseCommand(text: string): Command | null {
  const match = text.trim().match(/^\/(\w+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1].toLowerCase();
  // Quotes around the song are optional: /play "never gonna give you up".
  const rest = (match[2] ?? "").trim().replace(/^["“”']([\s\S]*)["“”']$/, "$1").trim();
  if (name === "play" || name === "p") return { kind: "play", query: rest };
  if (name === "pause" || name === "unpause" || name === "skip" || name === "queue" || name === "help") return { kind: name };
  if (name === "resume") return { kind: "unpause" };
  if (name === "next") return { kind: "skip" };
  if (name === "q" || name === "np") return { kind: "queue" };
  return { kind: "help" };
}

export const position = (state: MusicState, now: number) => state.paused ?? Math.max(0, now - state.started);

// Moves past every song that has finished by now, so the queue keeps going with nobody typing.
// A song with an unknown length (0) waits for a listener's player to report that it ended.
export function advance(state: MusicState, now: number): MusicState {
  const queue = [...state.queue];
  let started = state.started;
  while (state.paused === null && queue.length && queue[0].duration > 0 && now >= started + queue[0].duration) {
    started += queue[0].duration;
    queue.shift();
  }
  return { queue, started, paused: queue.length ? state.paused : null };
}

export const formatTime = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(s % 60).padStart(2, "0");
};

export const helpText = [
  "Music Bot commands. Type them in any text channel while you're in a voice room, and the music plays for everyone in that room (in Music Bot, it plays in Rarr Lounge if you're not in one):",
  "`/play song name or YouTube link` – play a song, or add it to the queue",
  "`/pause` – pause the music",
  "`/unpause` – carry on playing",
  "`/skip` – skip to the next song",
  "`/queue` – show what's playing and what's next",
].join("\n");

// Runs one command against the state. Returns the new state and the bot's reply.
export function apply(state: MusicState, command: Command, now: number, song?: Song): { state: MusicState; reply: string } {
  const current = state.queue[0];
  switch (command.kind) {
    case "play": {
      if (!song) return { state, reply: "I couldn't find that song." };
      if (!current) return { state: { queue: [song], started: now, paused: null }, reply: "▶️ Now playing **" + song.title + "**" + length(song) + " in Rarr Lounge." };
      if (state.queue.length >= MAX_QUEUE) return { state, reply: "The queue is full (" + MAX_QUEUE + " songs). Try again after a few have played." };
      return { state: { ...state, queue: [...state.queue, song] }, reply: "➕ Queued **" + song.title + "**" + length(song) + " at position " + state.queue.length + "." };
    }
    case "pause":
      if (!current) return { state, reply: "Nothing is playing." };
      if (state.paused !== null) return { state, reply: "Already paused. Use `/unpause` to carry on." };
      return { state: { ...state, paused: position(state, now) }, reply: "⏸️ Paused **" + current.title + "**." };
    case "unpause":
      if (!current) return { state, reply: "Nothing is queued. Use `/play` to start some music." };
      if (state.paused === null) return { state, reply: "It's already playing." };
      return { state: { ...state, started: now - state.paused, paused: null }, reply: "▶️ Playing **" + current.title + "** again." };
    case "skip": {
      if (!current) return { state, reply: "Nothing is playing." };
      const queue = state.queue.slice(1);
      const next = queue[0];
      return { state: { queue, started: now, paused: null }, reply: "⏭️ Skipped **" + current.title + "**." + (next ? " Now playing **" + next.title + "**" + length(next) + "." : " The queue is empty.") };
    }
    case "queue": {
      if (!current) return { state, reply: "The queue is empty. Use `/play` to add a song." };
      const lines = [(state.paused === null ? "▶️ " : "⏸️ ") + "**" + current.title + "** (" + formatTime(position(state, now)) + (current.duration ? " / " + formatTime(current.duration) : "") + ") – added by " + current.by];
      state.queue.slice(1, 11).forEach((s, i) => lines.push((i + 1) + ". " + s.title + length(s) + " – added by " + s.by));
      if (state.queue.length > 11) lines.push("…and " + (state.queue.length - 11) + " more.");
      return { state, reply: lines.join("\n") };
    }
    default:
      return { state, reply: helpText };
  }
}
const length = (song: Song) => song.duration ? " (" + formatTime(song.duration) + ")" : "";

// Accepts youtube.com/watch?v=, youtu.be/, /shorts/, /embed/ and music.youtube.com links.
export function videoId(text: string): string | null {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = url.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = url.pathname === "/watch" ? url.searchParams.get("v") : url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1] ?? null;
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

// ISO 8601 durations from the YouTube Data API, such as PT1H2M3S.
export function isoDuration(value: string): number {
  const m = value.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  return (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60 + Number(m[4] ?? 0)) * 1000;
}

const decodeEntities = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: "\"", "#39": "'" })[e as string]!);

// One result in the /play suggestions list.
export type Suggestion = { id: string; title: string; channel: string; duration: number; live: boolean };

// Cache keys for searches, so "Never  Gonna" and "never gonna" share one lookup.
export const searchKey = (query: string) => query.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 100);

// Searches YouTube for videos that can be played in an embedded player, best match first. Costs
// 101 units of the YouTube Data API's 10,000 a day, so callers cache the results (worker/ra.ts).
export async function searchSongs(query: string, key: string, fetcher: typeof fetch = fetch, limit = 6): Promise<Suggestion[] | string> {
  const signal = AbortSignal.timeout(6000);
  try {
    const search = new URL("https://www.googleapis.com/youtube/v3/search");
    for (const [k, v] of Object.entries({ part: "snippet", type: "video", maxResults: String(limit + 2), videoEmbeddable: "true", videoSyndicated: "true", safeSearch: "none", q: query.slice(0, 200), key })) search.searchParams.set(k, v);
    const found = await fetcher(search, { signal });
    if (!found.ok) return found.status === 403 ? "YouTube search is unavailable right now (the daily search limit may be used up). Paste a YouTube link instead." : "YouTube search failed. Try again in a moment.";
    const items = ((await found.json()) as { items?: { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string; liveBroadcastContent?: string } }[] }).items ?? [];
    const ids = items.map(i => i.id?.videoId).filter((id): id is string => !!id && /^[A-Za-z0-9_-]{11}$/.test(id));
    if (!ids.length) return [];
    // A second, 1-unit call for each video's length and whether its owner allows embedding.
    const details = new URL("https://www.googleapis.com/youtube/v3/videos");
    for (const [k, v] of Object.entries({ part: "contentDetails,status", id: ids.join(","), key })) details.searchParams.set(k, v);
    const response = await fetcher(details, { signal });
    const info = new Map<string, { duration?: string; embeddable?: boolean }>();
    if (response.ok) for (const v of ((await response.json()) as { items?: { id?: string; contentDetails?: { duration?: string }; status?: { embeddable?: boolean } }[] }).items ?? [])
      if (v.id) info.set(v.id, { duration: v.contentDetails?.duration, embeddable: v.status?.embeddable });
    const results: Suggestion[] = [];
    for (const item of items) {
      const id = item.id?.videoId;
      if (!id || !ids.includes(id) || info.get(id)?.embeddable === false) continue;
      const live = item.snippet?.liveBroadcastContent === "live";
      results.push({ id, title: clean(item.snippet?.title ?? ""), channel: item.snippet?.channelTitle ? clean(item.snippet.channelTitle).slice(0, 80) : "", duration: live ? 0 : isoDuration(info.get(id)?.duration ?? ""), live });
    }
    return results.slice(0, limit);
  } catch {
    return "Couldn't reach YouTube. Try again in a moment.";
  }
}

// Finds a song by name (needs YOUTUBE_API_KEY) or by link. Returns null when there's no playable match,
// or a string explaining what went wrong.
export async function findSong(query: string, by: string, key: string | undefined, fetcher: typeof fetch = fetch): Promise<Song | string | null> {
  const signal = AbortSignal.timeout(8000);
  let id = videoId(query);
  try {
    if (key) {
      if (!id) {
        const search = new URL("https://www.googleapis.com/youtube/v3/search");
        for (const [k, v] of Object.entries({ part: "id", type: "video", maxResults: "1", videoEmbeddable: "true", safeSearch: "none", q: query.slice(0, 200), key })) search.searchParams.set(k, v);
        const found = await fetcher(search, { signal });
        if (!found.ok) return found.status === 403 ? "YouTube search is unavailable right now (the daily search limit may be used up). Try a YouTube link instead." : null;
        id = ((await found.json()) as { items?: { id?: { videoId?: string } }[] }).items?.[0]?.id?.videoId ?? null;
        if (!id) return null;
      }
      const details = new URL("https://www.googleapis.com/youtube/v3/videos");
      for (const [k, v] of Object.entries({ part: "snippet,contentDetails,status", id, key })) details.searchParams.set(k, v);
      const response = await fetcher(details, { signal });
      if (!response.ok) return null;
      const video = ((await response.json()) as { items?: { snippet?: { title?: string; liveBroadcastContent?: string }; contentDetails?: { duration?: string }; status?: { embeddable?: boolean } }[] }).items?.[0];
      if (!video) return null;
      if (video.status?.embeddable === false) return "That video's owner doesn't allow it to be played outside YouTube. Try another one.";
      const live = video.snippet?.liveBroadcastContent === "live";
      return { id, title: clean(video.snippet?.title ?? "YouTube video"), duration: live ? 0 : isoDuration(video.contentDetails?.duration ?? ""), by };
    }
    if (!id) return "Searching by song name isn't set up yet. Paste a YouTube link instead, or ask the admin to add a YouTube API key.";
    // Without an API key, a link still works; the title comes from YouTube's public oEmbed endpoint.
    const oembed = await fetcher("https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + id), { signal });
    if (!oembed.ok) return null;
    return { id, title: clean(((await oembed.json()) as { title?: string }).title ?? "YouTube video"), duration: 0, by };
  } catch {
    return "Couldn't reach YouTube. Try again in a moment.";
  }
}
// Titles appear in chat as plain text; strip markdown that would change how the bot's message looks.
const clean = (title: string) => decodeEntities(title).replace(/[*_`~|\\[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 150) || "YouTube video";
