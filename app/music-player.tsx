"use client";

// The music bot's player. Everyone in a voice room that has a music queue gets this small YouTube
// player, kept in step with the queue on the server (worker/music.ts). Nothing is downloaded or
// relayed: each listener's browser plays the song straight from YouTube.

import { useEffect, useRef, useState } from "react";
import { Music } from "lucide-react";
import { request } from "./ra-client";

type Song = { id: string; title: string; duration: number; by: string };
type MusicView = { room: string; now: number; queue: Song[]; total: number; playing: boolean; position: number };

// The small part of the YouTube IFrame Player API used here.
type Player = {
  loadVideoById(options: { videoId: string; startSeconds: number }): void;
  cueVideoById(options: { videoId: string; startSeconds: number }): void;
  playVideo(): void; pauseVideo(): void; stopVideo(): void; seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number; getPlayerState(): number; getVideoData(): { video_id?: string };
  mute(): void; unMute(): void; destroy(): void;
};
type PlayerEvent = { data: number; target: Player };
type YouTube = { Player: new (element: HTMLElement, options: object) => Player };
declare global { interface Window { YT?: YouTube; onYouTubeIframeAPIReady?: () => void } }

const ENDED = 0, PLAYING = 1, PAUSED = 2, BUFFERING = 3;
const POLL_MS = 3000;

let api: Promise<YouTube> | null = null;
function loadApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  api ??= new Promise<YouTube>((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { previous?.(); resolve(window.YT!); };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => { api = null; reject(new Error("The YouTube player could not load.")); };
    document.head.appendChild(script);
  });
  return api;
}

export default function MusicPlayer({ room, deaf }: { room: string; deaf: boolean }) {
  const [music, setMusic] = useState<MusicView | null>(null);
  // Both are tied to the song they're about, so they clear themselves when the song changes
  // instead of being reset from an effect.
  const [problem, setProblem] = useState<{ song: string; text: string } | null>(null);
  const [blockedSong, setBlockedSong] = useState("");
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<Player | null>(null);
  const ready = useRef(false);
  const creating = useRef(false);
  const latest = useRef<MusicView | null>(null);
  // Server clock minus this device's clock, so every listener lands on the same second.
  const offset = useRef(0);
  const reported = useRef("");
  const deafRef = useRef(deaf);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false, timer = 0;
    const tick = async () => {
      window.clearTimeout(timer);
      const sent = Date.now();
      try {
        const { music } = await request<{ music: MusicView }>("music?channel=" + encodeURIComponent(room));
        offset.current = music.now - (sent + Date.now()) / 2;
        if (!stopped) setMusic(music);
      } catch {
        // Try again on the next poll.
      }
      if (!stopped) timer = window.setTimeout(tick, POLL_MS);
    };
    refresh.current = () => void tick();
    void tick();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [room]);

  const sync = () => {
    const m = latest.current, p = player.current;
    if (!m || !p || !ready.current) return;
    const song = m.queue[0];
    if (!song) return;
    const target = (m.playing ? m.position + (Date.now() + offset.current - m.now) : m.position) / 1000;
    if (p.getVideoData()?.video_id !== song.id) {
      if (m.playing) p.loadVideoById({ videoId: song.id, startSeconds: target });
      else p.cueVideoById({ videoId: song.id, startSeconds: target });
      return;
    }
    const state = p.getPlayerState();
    if (state === ENDED) return;
    if (m.playing) {
      if (state !== BUFFERING && Math.abs(p.getCurrentTime() - target) > 3) p.seekTo(target, true);
      if (state !== PLAYING && state !== BUFFERING) {
        p.playVideo();
        // Browsers can refuse to start sound until the page is clicked; offer a button if so.
        window.setTimeout(() => {
          const now = player.current?.getPlayerState();
          const current = latest.current;
          setBlockedSong(current?.playing && now !== PLAYING && now !== BUFFERING ? current.queue[0]?.id ?? "" : "");
        }, 2500);
      }
    } else {
      if (state === PLAYING || state === BUFFERING) p.pauseVideo();
      if (Math.abs(p.getCurrentTime() - target) > 2) p.seekTo(target, true);
    }
  };

  useEffect(() => {
    latest.current = music;
    const song = music?.queue[0];
    if (!song) {
      ready.current = false;
      try { player.current?.destroy(); } catch { /* already gone with its card */ }
      player.current = null;
      return;
    }
    if (player.current) { sync(); return; }
    if (creating.current || !host.current) return;
    creating.current = true;
    loadApi().then(YT => {
      creating.current = false;
      if (!host.current || !latest.current?.queue[0] || player.current) return;
      // The API replaces the element it's given, so give it one React doesn't manage.
      const element = host.current.appendChild(document.createElement("div"));
      player.current = new YT.Player(element, {
        host: "https://www.youtube-nocookie.com",
        width: "100%", height: "100%",
        playerVars: { autoplay: 0, playsinline: 1, rel: 0, origin: location.origin },
        events: {
          onReady: () => {
            ready.current = true;
            if (deafRef.current) player.current?.mute();
            sync();
          },
          onStateChange: (e: PlayerEvent) => {
            if (e.data === PLAYING) setBlockedSong("");
            const current = latest.current?.queue[0];
            if (e.data === ENDED && current && reported.current !== current.id + "@" + latest.current?.position) {
              reported.current = current.id + "@" + latest.current?.position;
              void request("music", { channel: room, action: "ended", video: current.id }).catch(() => {}).finally(() => refresh.current());
            }
            // Someone paused or scrubbed their own player; the shared queue decides.
            if (e.data === PAUSED && latest.current?.playing) window.setTimeout(sync, 1500);
          },
          onError: (e: PlayerEvent) => {
            const text = e.data === 101 || e.data === 150 ? "This song can't be played outside YouTube. Type /skip to move on."
              : e.data === 100 ? "This video is unavailable. Type /skip to move on."
              : e.data === 153 ? "YouTube refused to play here (error 153: the page didn't send its address). Reload the page; if it keeps happening, the server's Referrer-Policy is blocking YouTube."
              : "The YouTube player hit a problem (error " + e.data + ").";
            setProblem({ song: latest.current?.queue[0]?.id ?? "", text });
          },
        },
      });
    }).catch((error: Error) => { creating.current = false; setProblem({ song: song.id, text: error.message }); });
    // sync reads only refs, so it doesn't need to be a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [music]);

  useEffect(() => {
    deafRef.current = deaf;
    if (!ready.current) return;
    if (deaf) player.current?.mute(); else player.current?.unMute();
  }, [deaf]);

  useEffect(() => () => { try { player.current?.destroy(); } catch { /* ignore */ } player.current = null; }, []);

  const song = music?.queue[0];
  if (!music || !song) return null;
  const next = music.queue[1];
  return <aside className="music-player" aria-label="Music Bot">
    <header>
      <Music size={16} aria-hidden="true" />
      <span className="music-title"><small>{music.playing ? "Now playing" : "Paused"}</small><b title={song.title}>{song.title}</b></span>
    </header>
    <div className="music-video" ref={host} />
    {blockedSong === song.id && <button type="button" className="primary" onClick={() => { player.current?.playVideo(); setBlockedSong(""); }}>Click to hear the music</button>}
    {problem?.song === song.id && <small className="music-problem" role="alert">{problem.text}</small>}
    <small className="music-next">{next ? "Up next: " + next.title + (music.total > 2 ? " (+" + (music.total - 2) + " more)" : "") : "Nothing queued next."} Type /play, /pause, /unpause or /skip in any text channel.</small>
  </aside>;
}
