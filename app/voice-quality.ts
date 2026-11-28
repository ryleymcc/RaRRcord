import type { Preferences } from "./ra-client";

// How call audio is encoded. WebRTC's Opus default is 32 Kbps mono with no protection against lost packets
// beyond Opus's own FEC, which only kicks in after loss is already reported. These settings raise that.
export type VoiceQuality = NonNullable<Preferences["voiceQuality"]>;
export const voiceQualities: { value: VoiceQuality; label: string; kbps: number }[] = [
  { value: "high", label: "High · 64 Kbps (recommended)", kbps: 64 },
  { value: "studio", label: "Studio · 96 Kbps", kbps: 96 },
  { value: "saver", label: "Data saver · 32 Kbps", kbps: 32 },
];

export function voiceQuality(prefs: Pick<Preferences, "voiceQuality">): VoiceQuality {
  return voiceQualities.some(q => q.value === prefs.voiceQuality) ? prefs.voiceQuality! : "high";
}

/** The Opus bitrate for the microphone, in bits per second. Chrome honours a sender's maxBitrate for audio. */
export function voiceBitrate(prefs: Pick<Preferences, "voiceQuality">) {
  return voiceQualities.find(q => q.value === voiceQuality(prefs))!.kbps * 1000;
}

/** Screen-share sound (games, videos, music) is sent as stereo music-grade Opus. */
export const streamAudioBitrate = 128_000;

type Codec = { mimeType: string; sdpFmtpLine?: string };
/**
 * Puts RED (RFC 2198 redundant audio) ahead of Opus. Each packet then also carries the previous frame,
 * so a single lost packet costs nothing audible. Chrome only sends RED when it is the preferred codec.
 * Browsers without RED keep their own order.
 */
export function redundantAudioPreferences<T extends Codec>(codecs: T[]): T[] {
  const red = codecs.filter(c => /\/red$/i.test(c.mimeType));
  if (!red.length || !codecs.some(c => /\/opus$/i.test(c.mimeType))) return codecs;
  return [...red, ...codecs.filter(c => !/\/red$/i.test(c.mimeType))];
}

/**
 * Asks for stereo Opus in the given m-sections of a remote description. The remote's fmtp line tells
 * this browser how to encode what it sends, so editing what we received only changes our own encoder.
 */
export function withStereoOpus(sdp: string, mids: Set<string>) {
  if (!mids.size) return sdp;
  const sections = sdp.split(/(?=^m=)/m);
  return sections.map(section => {
    if (!section.startsWith("m=audio")) return section;
    const mid = section.match(/^a=mid:(\S+)/m)?.[1];
    if (!mid || !mids.has(mid)) return section;
    const opus = section.match(/^a=rtpmap:(\d+) opus\/48000\/2/im)?.[1];
    if (!opus) return section;
    const fmtp = new RegExp("^a=fmtp:" + opus + " (.*)$", "m");
    const add = (line: string) => {
      const params = line.split(";").map(p => p.trim()).filter(p => p && !/^(stereo|sprop-stereo)=/i.test(p));
      return [...params, "stereo=1", "sprop-stereo=1"].join(";");
    };
    if (fmtp.test(section)) return section.replace(fmtp, (_, line: string) => "a=fmtp:" + opus + " " + add(line));
    const eol = section.includes("\r\n") ? "\r\n" : "\n";
    return section.replace(new RegExp("^(a=rtpmap:" + opus + " .*)$", "m"), "$1" + eol + "a=fmtp:" + opus + " stereo=1;sprop-stereo=1");
  }).join("");
}
