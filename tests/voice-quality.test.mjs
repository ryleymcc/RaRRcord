import assert from "node:assert/strict";
import { test } from "node:test";
import { defaults } from "../app/ra-client.ts";
import { redundantAudioPreferences, voiceBitrate, voiceQuality, withStereoOpus } from "../app/voice-quality.ts";

test("voice defaults to 64 Kbps Opus and ignores unknown settings",()=>{
  assert.equal(voiceQuality(defaults),"high");
  assert.equal(voiceBitrate(defaults),64000);
  assert.equal(voiceBitrate({voiceQuality:"studio"}),96000);
  assert.equal(voiceBitrate({voiceQuality:"saver"}),32000);
  assert.equal(voiceBitrate({voiceQuality:"bogus"}),64000);
});

test("RED goes ahead of Opus only when the browser has both",()=>{
  const opus={mimeType:"audio/opus"},red={mimeType:"audio/red"},g722={mimeType:"audio/G722"};
  assert.deepEqual(redundantAudioPreferences([opus,red,g722]),[red,opus,g722]);
  assert.deepEqual(redundantAudioPreferences([opus,g722]),[opus,g722]);
  assert.deepEqual(redundantAudioPreferences([red,g722]),[red,g722]);
});

const sdp=[
  "v=0","o=- 1 2 IN IP4 127.0.0.1","s=-","t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63","a=mid:0","a=rtpmap:111 opus/48000/2","a=fmtp:111 minptime=10;useinbandfec=1","a=rtpmap:63 red/48000/2",
  "m=video 9 UDP/TLS/RTP/SAVPF 96","a=mid:1","a=rtpmap:96 VP8/90000",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111","a=mid:2","a=rtpmap:111 opus/48000/2","a=fmtp:111 minptime=10;useinbandfec=1;stereo=0","",
].join("\r\n");

test("stereo is asked for only in the screen-share audio sections",()=>{
  const out=withStereoOpus(sdp,new Set(["2"]));
  const sections=out.split(/(?=^m=)/m);
  assert.match(sections[1],/a=fmtp:111 minptime=10;useinbandfec=1\r\n/);
  assert.match(sections[3],/a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1\r\n/);
  assert.equal(withStereoOpus(sdp,new Set()),sdp);
  const bare=sdp.replace("a=fmtp:111 minptime=10;useinbandfec=1;stereo=0\r\n","");
  assert.match(withStereoOpus(bare,new Set(["2"])),/a=rtpmap:111 opus\/48000\/2\r\na=fmtp:111 stereo=1;sprop-stereo=1\r\n$/);
});
