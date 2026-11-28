import {test} from "node:test";
import assert from "node:assert/strict";
import {playChatPing, prepareChatPing} from "../app/voice-sounds.ts";

test("a ping waits for a suspended audio context and falls back from a missing output", async t => {
  const events=[];
  let context,finishResume;
  const param={setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}};
  const originalAudioContext=globalThis.AudioContext;
  t.after(()=>{globalThis.AudioContext=originalAudioContext;});
  globalThis.AudioContext=class {
    constructor(){
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- Keep the browser-created fake instance for assertions.
      context=this;
    }
    state="running";
    sinkId="old-output";
    currentTime=0;
    destination={};
    resume(){
      events.push("resume");
      return new Promise(resolve=>{
        finishResume=()=>{this.state="running";resolve();};
      });
    }
    async setSinkId(id){
      events.push(id || "default output");
      if(id==="unavailable")throw Error("Output unplugged");
      this.sinkId=id;
    }
    createOscillator(){
      return {
        frequency:param,
        connect:gain=>gain,
        start:()=>events.push("start"),
        stop(){},
      };
    }
    createGain(){return {gain:param,connect(){}};}
  };
  prepareChatPing();
  context.state="suspended";
  const playback=playChatPing("unavailable");
  assert.deepEqual(events,["resume"]);
  finishResume();
  assert.equal(await playback,true);
  assert.deepEqual(events,["resume","unavailable","default output","start"]);

  t.mock.timers.enable({apis:["setTimeout"]});
  context.state="suspended";
  const missed=playChatPing();
  t.mock.timers.tick(1200);
  assert.equal(await missed,false);
  finishResume();
  await Promise.resolve();
  assert.equal(events.filter(event=>event==="start").length,1);
});
