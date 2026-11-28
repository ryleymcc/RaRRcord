// Synthesized cues use Web Audio so there are no sound files to ship.
export type VoiceCue = "join" | "leave";

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void>; sinkId?: string };

let context: SinkContext | null = null;

function audioContext() {
  if (typeof AudioContext === "undefined") return null;
  try {
    if (!context || context.state === "closed") context = new AudioContext() as SinkContext;
    return context;
  }
  catch { return null; }
}

function audio(output: string) {
  const context = audioContext();
  if (!context) return null;
  if (context.state === "suspended") void context.resume().catch(() => {});
  if (context.setSinkId && (context.sinkId ?? "") !== output) void context.setSinkId(output).catch(() => {});
  return context;
}

// Each note glides slightly upward into its pitch, which gives the rounded "bloop" feel.
function note(ctx: AudioContext, destination: AudioNode, frequency: number, start: number, length: number) {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(1, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  gain.connect(destination);
  for (const [type, multiple, level] of [["sine", 1, 1], ["triangle", 2, 0.12]] as const) {
    const osc = ctx.createOscillator();
    const voice = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(frequency * multiple * 0.94, start);
    osc.frequency.exponentialRampToValueAtTime(frequency * multiple, start + 0.035);
    voice.gain.value = level;
    osc.connect(voice).connect(gain);
    osc.start(start);
    osc.stop(start + length + 0.02);
  }
}

// A line you choose to hear out loud when a particular person joins your voice room.
export type JoinAnnouncement = { user: string; text: string };

// Trims each row, drops blank ones and keeps at most 20 lines of up to 100 characters.
export function cleanAnnouncements(list: JoinAnnouncement[] | undefined): JoinAnnouncement[] {
  return (Array.isArray(list) ? list : [])
    .map(row => ({ user: String(row?.user ?? "").trim().replace(/^@+/, "").slice(0, 40), text: String(row?.text ?? "").trim().slice(0, 100) }))
    .filter(row => row.user && row.text)
    .slice(0, 20);
}

// The line for this username, ignoring case and a leading @, or "" when there isn't one.
export function joinAnnouncement(list: JoinAnnouncement[] | undefined, username: string): string {
  const wanted = String(username ?? "").trim().replace(/^@+/, "").toLowerCase();
  if (!wanted) return "";
  return cleanAnnouncements(list).find(row => row.user.toLowerCase() === wanted)?.text ?? "";
}

// Uses the browser's built-in speech, so there are no sound files. Only this device hears it.
export function speakAnnouncement(text: string) {
  if (typeof speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return;
  const line = text.trim().slice(0, 100);
  if (!line) return;
  speechSynthesis.speak(new SpeechSynthesisUtterance(line));
}

export function playVoiceCue(cue: VoiceCue, output = "", volume = 0.22) {
  const ctx = audio(output);
  if (!ctx) return;
  const master = ctx.createGain();
  master.gain.value = volume;
  master.connect(ctx.destination);
  const notes = cue === "join" ? [587.33, 880] : [880, 587.33];
  const start = ctx.currentTime + 0.01;
  notes.forEach((frequency, i) => note(ctx, master, frequency, start + i * 0.085, 0.2));
  setTimeout(() => master.disconnect(), 600);
}

// Call from a user interaction so the browser can unlock playback for later polls.
export function prepareChatPing() {
  const ctx = audioContext();
  if (ctx && ctx.state !== "running") void ctx.resume().catch(() => {});
}

async function readyToPlayPing(ctx: SinkContext, output: string) {
  try {
    if (ctx.state !== "running") await ctx.resume();
    if (ctx.setSinkId && (ctx.sinkId ?? "") !== output) {
      try { await ctx.setSinkId(output); }
      catch {
        if (ctx.sinkId) await ctx.setSinkId("").catch(() => {});
      }
    }
    return ctx.state === "running";
  } catch { return false; }
}

export async function playChatPing(output = "") {
  if (!context && !globalThis.navigator?.userActivation?.hasBeenActive) return false;
  const ctx = audioContext();
  if (!ctx) return false;
  // A browser may wait for a gesture to resume. Drop the ping if it would play late.
  const resumeTimeout = 1200;
  const deadline = performance.now() + resumeTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ready: boolean;
  try {
    ready = await Promise.race([
      readyToPlayPing(ctx, output),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), resumeTimeout); }),
    ]);
  } finally { clearTimeout(timer); }
  if (!ready || ctx.state !== "running" || performance.now() > deadline) return false;

  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  const start = ctx.currentTime + 0.01;
  oscillator.frequency.setValueAtTime(880, start);
  oscillator.frequency.exponentialRampToValueAtTime(1174.66, start + 0.035);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.linearRampToValueAtTime(0.28, start + 0.012);
  gain.gain.linearRampToValueAtTime(0.20, start + 0.09);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.21);
  oscillator.connect(gain).connect(ctx.destination);
  oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
  oscillator.start(start);
  oscillator.stop(start + 0.22);
  return true;
}
