import { outboundPolicy } from "../deploy/vps/realtime.ts";
import { MAX_BUFFERED_BYTES } from "../lib/realtime-protocol.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  reconnectDelay,
  VERSION,
  SUBPROTOCOL,
} from "../lib/realtime-protocol.ts";
import { parseClientEvent } from "../lib/realtime-validation.ts";

const example = {
  type: "message.create",
  requestId: "a1e437e4-c9bc-476e-95a4-df8540b445d7",
  version: VERSION,
  payload: {
    channel: "general",
    text: "Message",
    clientMessageId: "059dcb30-7906-49da-928b-dff4730eb94e",
    reply: 4,
  },
};

test("protocol round trips and enforces version, envelope and strict payloads", () => {
  assert.equal(SUBPROTOCOL, "rarrcord.v" + VERSION);
  assert.deepEqual(parseClientEvent(JSON.stringify(example)), example);
  for (const invalid of [
    { ...example, version: 9 },
    { ...example, requestId: "reused without UUID" },
    { ...example, type: "constructor" },
    { ...example, payload: null },
    { ...example, payload: { ...example.payload, uid: "forged" } },
    { ...example, payload: { ...example.payload, text: " " } },
    { ...example, payload: { ...example.payload, reply: 0 } },
    { ...example, payload: { ...example.payload, text: "x".repeat(8001) } },
    {
      ...example,
      payload: { ...example.payload, attachment: "../other-file" },
    },
    { ...example, payload: { ...example.payload, channel: "unsafe/segment" } },
  ])
    assert.equal(parseClientEvent(JSON.stringify(invalid)), undefined);
  for (const raw of ["{", "[]", "null", "\u0000"])
    assert.equal(parseClientEvent(raw), undefined);
});

test("resume and RTC schemas bound collections and each individual candidate", () => {
  const row = { channel: "general", cursor: 100 };
  const resume = {
    ...example,
    type: "connection.resume",
    payload: { notices: "latest", subscriptions: [row] },
  };
  assert.ok(parseClientEvent(JSON.stringify(resume)));
  assert.equal(
    parseClientEvent(
      JSON.stringify({
        ...resume,
        payload: { ...resume.payload, subscriptions: Array(9).fill(row) },
      }),
    ),
    undefined,
  );
  const peer = "bd858b18-1ea4-41ab-a622-c42fd41b2ce6";
  const target = "3874bf23-a8ac-4279-928e-8487907f9f19";
  const ice = {
    ...example,
    type: "rtc.ice_candidate",
    payload: {
      channel: "gaming",
      peer,
      target,
      values: [{ candidate: "candidate:data", sdpMid: "0", sdpMLineIndex: 0 }],
    },
  };
  assert.ok(parseClientEvent(JSON.stringify(ice)));
  assert.equal(
    parseClientEvent(
      JSON.stringify({
        ...ice,
        payload: { ...ice.payload, values: [{ candidate: "x".repeat(4097) }] },
      }),
    ),
    undefined,
  );
});

test("exponential reconnect delays are bounded and jittered", () => {
  assert.deepEqual(
    [0, 1, 2, 3].map((attempt) => reconnectDelay(attempt, 15_000, 0.5)),
    [300, 600, 1200, 2400],
  );
  assert.equal(reconnectDelay(30, 15_000, 0), 7500);
  assert.equal(reconnectDelay(80, 10_000, 1), 10_000);
});

test("slow socket queues drop ephemeral frames and disconnect for durable overflow", () => {
  assert.equal(outboundPolicy(MAX_BUFFERED_BYTES / 2, 1, true), "drop");
  assert.equal(outboundPolicy(MAX_BUFFERED_BYTES / 2, 1, false), "send");
  assert.equal(outboundPolicy(MAX_BUFFERED_BYTES - 1, 1, false), "send");
  assert.equal(outboundPolicy(MAX_BUFFERED_BYTES - 1, 2, false), "disconnect");
});
