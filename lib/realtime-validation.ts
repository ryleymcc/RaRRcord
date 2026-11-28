import { z } from "zod";
import {
  MAX_SUBSCRIPTIONS,
  VERSION,
  type ClientEvent,
  type ClientType,
} from "./realtime-protocol.ts";

const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/);
const uuid = z.uuid();
const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const messageId = cursor.positive();
const channel = { channel: identifier };
const target = { ...channel, id: messageId };
const peer = { ...channel, peer: uuid };
const candidate = z.strictObject({
  candidate: z.string().max(4096).optional(),
  sdpMid: z.string().max(128).nullish(),
  sdpMLineIndex: z.number().int().nonnegative().max(1024).nullish(),
  usernameFragment: z.string().max(256).nullish(),
});
const medium = z.enum(["voice", "cam", "screen"]);
const description = <T extends "offer" | "answer">(type: T) =>
  z.strictObject({ type: z.literal(type), sdp: z.string().min(1).max(36000) });
const rtc = { ...peer, target: uuid };
export const clientSchemas = {
  "connection.resume": z.strictObject({
    subscriptions: z
      .array(z.strictObject({ ...channel, cursor }))
      .max(MAX_SUBSCRIPTIONS),
    notices: z.union([cursor, z.literal("latest")]),
    voice: z.strictObject({ ...peer, cursor }).optional(),
  }),
  "connection.ping": z.strictObject({}),
  "channel.subscribe": z.strictObject({ ...channel, cursor }),
  "channel.unsubscribe": z.strictObject(channel),
  "message.create": z
    .strictObject({
      ...channel,
      clientMessageId: uuid,
      text: z.string().max(8000),
      reply: messageId.optional(),
      attachment: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .refine((value) => !!value.text.trim() || !!value.attachment),
  "message.update": z.strictObject({
    ...target,
    text: z.string().min(1).max(8000),
  }),
  "message.delete": z.strictObject(target),
  "message.pin": z.strictObject(target),
  "message.report": z.strictObject({
    ...target,
    reason: z.string().min(1).max(240),
  }),
  "message.read": z.strictObject(target),
  "reaction.add": z.strictObject({
    ...target,
    emoji: z.string().min(1).max(64),
  }),
  "reaction.remove": z.strictObject({
    ...target,
    emoji: z.string().min(1).max(64),
  }),
  "typing.start": z.strictObject(channel),
  "typing.stop": z.strictObject(channel),
  "presence.update": z.strictObject({ idle: z.boolean() }),
  "voice.join": z.strictObject(peer),
  "voice.leave": z.strictObject(peer),
  "voice.sync": z.strictObject({ ...peer, cursor }),
  "voice.media": z.strictObject({
    ...peer,
    cam: z.boolean(),
    screen: z.boolean(),
  }),
  "rtc.offer": z.strictObject({ ...rtc, value: description("offer") }),
  "rtc.answer": z.strictObject({ ...rtc, value: description("answer") }),
  "rtc.ice_candidate": z.strictObject({
    ...rtc,
    values: z.array(candidate).min(1).max(64),
  }),
  "rtc.control": z.strictObject({
    ...rtc,
    data: z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("subscribe"),
        medium,
        active: z.boolean(),
      }),
      z.strictObject({
        type: z.literal("tracks"),
        labels: z
          .record(z.string().max(128), medium)
          .refine((labels) => Object.keys(labels).length <= 24),
      }),
    ]),
  }),
} as const;

const envelope = z.strictObject({
  version: z.literal(VERSION),
  type: z.string().max(64),
  requestId: uuid,
  payload: z.unknown(),
});

export function parseClientEvent(raw: string): ClientEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  const result = envelope.safeParse(value);
  if (!result.success || !Object.hasOwn(clientSchemas, result.data.type))
    return;
  const type = result.data.type as ClientType;
  const parsed = clientSchemas[type].safeParse(result.data.payload);
  if (!parsed.success) return;
  return { ...result.data, type, payload: parsed.data } as ClientEvent;
}
