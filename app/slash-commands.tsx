"use client";

// The slash-command box above the message composer, like a Discord music bot's: typing "/" lists the
// music commands, and "/play <words>" lists YouTube videos as you type. Picking a video sends
// "/play <its link>", so the bot plays exactly that video (worker/music.ts runs the commands).

import { useEffect, useState, type KeyboardEvent } from "react";
import { Music, Pause, Play, SkipForward, ListMusic, CircleHelp, Search } from "lucide-react";
import { request } from "./ra-client";

export type Suggestion = { id: string; title: string; channel: string; duration: number; live: boolean };
type Found = { query: string; configured: boolean; results: Suggestion[]; error?: string };

const COMMANDS = [
  { name: "play", hint: "song name or YouTube link", text: "Play a song, or add it to the queue", icon: Play },
  { name: "pause", hint: "", text: "Pause the music", icon: Pause },
  { name: "unpause", hint: "", text: "Carry on playing", icon: Music },
  { name: "skip", hint: "", text: "Skip to the next song", icon: SkipForward },
  { name: "queue", hint: "", text: "Show what's playing and what's next", icon: ListMusic },
  { name: "help", hint: "", text: "List the music commands", icon: CircleHelp },
];

const SEARCH_DELAY_MS = 350;

export const formatLength = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(s % 60).padStart(2, "0");
};

// What the draft asks for: a command name being typed, or a /play search.
export function slashQuery(draft: string): { kind: "command"; prefix: string } | { kind: "play"; query: string } | null {
  if (draft.includes("\n")) return null;
  const command = draft.match(/^\/(\w*)$/);
  if (command) return { kind: "command", prefix: command[1].toLowerCase() };
  const play = draft.match(/^\/(?:play|p)\s+(.+)$/i);
  if (play) return { kind: "play", query: play[1].trim() };
  return null;
}

type Item = { key: string; kind: "command"; name: string; hint: string; text: string; icon: typeof Play } | { key: string; kind: "song"; song: Suggestion };

export function useSlashCommands({ draft, enabled, setDraft, send }: {
  draft: string; enabled: boolean;
  setDraft: (text: string) => void;
  // Sends this text as a message.
  send: (text: string) => void;
}) {
  const [found, setFound] = useState<Found | null>(null);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState("");
  const slash = enabled && dismissed !== draft ? slashQuery(draft) : null;
  const query = slash?.kind === "play" ? slash.query : "";

  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const result = await request<Omit<Found, "query">>("musicsearch?q=" + encodeURIComponent(query));
        if (!cancelled) setFound({ query, ...result });
      } catch (error) {
        if (!cancelled) setFound({ query, configured: true, results: [], error: error instanceof Error ? error.message : "Search failed." });
      }
    }, SEARCH_DELAY_MS);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [query]);

  let items: Item[] = [];
  let note = "";
  if (slash?.kind === "command") {
    const matching = COMMANDS.filter(c => c.name.startsWith(slash.prefix));
    // "/pause" typed in full: Enter sends it rather than picking it again.
    if (!(matching.length === 1 && matching[0].name === slash.prefix && !matching[0].hint))
      items = matching.map(c => ({ key: "c-" + c.name, kind: "command" as const, ...c }));
  } else if (slash?.kind === "play") {
    const current = found?.query === query ? found : null;
    if (current) {
      items = current.results.map(song => ({ key: "s-" + song.id, kind: "song" as const, song }));
      if (current.error) note = current.error;
      else if (!current.configured && !items.length) note = "Search by song name isn't set up yet, so paste a YouTube link. (The admin can add a YOUTUBE_API_KEY to turn on search.)";
      else if (!items.length) note = "No videos found. Press Enter to try anyway.";
    } else note = "Searching YouTube…";
  }
  const open = !!slash && (items.length > 0 || !!note);
  const active = items.length ? items[Math.min(index, items.length - 1)] : undefined;

  const choose = (item: Item) => {
    setIndex(0);
    if (item.kind === "command") setDraft("/" + item.name + (item.hint ? " " : ""));
    else send("/play https://www.youtube.com/watch?v=" + item.song.id);
  };

  // Returns true when the key was for the suggestions box.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open) return false;
    if (e.key === "Escape") { e.preventDefault(); setDismissed(draft); return true; }
    if (!active) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const at = items.indexOf(active);
      setIndex((at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return true;
    }
    if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) { e.preventDefault(); choose(active); return true; }
    return false;
  };

  const element = open ? <div className="chat-picker slash-picker" id="slash-suggestions" role="listbox" aria-label={slash?.kind === "play" ? "YouTube results" : "Music commands"}>
    <div className="slash-heading">{slash?.kind === "play" ? <><Search size={13} aria-hidden="true" />YouTube results for “{query}”</> : <><Music size={13} aria-hidden="true" />Music Bot commands</>}</div>
    {items.map(item => <button key={item.key} type="button" id={"slash-" + item.key} role="option" tabIndex={-1} aria-selected={item === active}
      onPointerDown={e => e.preventDefault()} onMouseEnter={() => setIndex(items.indexOf(item))} onClick={() => choose(item)}>
      {item.kind === "command"
        ? <><item.icon size={18} aria-hidden="true" /><span className="slash-text"><b>/{item.name}{item.hint && <i> {item.hint}</i>}</b><small>{item.text}</small></span></>
        : <>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={"https://i.ytimg.com/vi/" + item.song.id + "/mqdefault.jpg"} alt="" width={64} height={36} loading="lazy" referrerPolicy="no-referrer" />
          <span className="slash-text"><b title={item.song.title}>{item.song.title}</b><small>{[item.song.channel, item.song.live ? "LIVE" : item.song.duration ? formatLength(item.song.duration) : ""].filter(Boolean).join(" · ")}</small></span>
        </>}
    </button>)}
    {note && <small className="slash-note" role="status">{note}</small>}
  </div> : null;

  return { open, element, onKeyDown, activeId: active ? "slash-" + active.key : undefined };
}
