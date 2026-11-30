import type { z } from "zod";
import type { clientSchemas } from "./realtime-validation.ts";

export const VERSION = 1;
export const SUBPROTOCOL = "rarrcord.v1";
export const MAX_FRAME_BYTES = 48 * 1024;
export const MAX_BUFFERED_BYTES = 512 * 1024;
export const MAX_SUBSCRIPTIONS = 8;

export type ClientPayloads = {
  [K in keyof typeof clientSchemas]: z.output<(typeof clientSchemas)[K]>;
};
export type ClientType = keyof ClientPayloads;
export type ClientEvent = {
  [K in ClientType]: {
    version: typeof VERSION;
    type: K;
    requestId: string;
    payload: ClientPayloads[K];
  };
}[ClientType];

export type Message = {
  id: number;
  uid: string;
  name: string;
  username: string;
  has_avatar: boolean;
  body: string;
  created: number;
  edited?: number;
  deleted: number;
  pinned: number;
  reply?: number;
  replyPreview?: ReplyPreview | null;
  attachment?: string;
  filename?: string;
  reactions?: string;
  my_reactions?: string;
  client_message_id?: string | null;
};
export type ReplyPreview = Pick<
  Message,
  "uid" | "name" | "username" | "has_avatar" | "body" | "filename"
>;
export type Participant = {
  uid: string;
  peer: string;
  name: string;
  cam: number;
  screen: number;
};
export type Signal = { id: number; sender: string; data: string };
export type Notice = {
  id: number;
  channel: string;
  channelName: string;
  sender: string;
  mentioned: boolean;
};
export type RoomMember = {
  channel: string;
  uid: string;
  name: string;
  has_avatar: boolean;
  cam: number;
  screen: number;
  joined?: number;
};
export type DirectMessage = {
  id: string;
  server: string | null;
  kind: "dm";
  name: string;
  category: string;
  description: string;
  permission: string;
  position: number;
  unread: number;
  lastMessage: number;
  readThrough: number;
  participants: {
    id: string;
    name: string;
    username: string;
    avatar?: boolean;
    status: string;
  }[];
};
export type ChangeType =
  | "message.created"
  | "message.updated"
  | "message.deleted"
  | "reaction.updated";
type ChatPayload = { channel: string; cursor: number; message: Message };
type InvalidationType =
  | "workspace.updated"
  | "channel.created"
  | "channel.updated"
  | "channel.deleted"
  | "server.updated"
  | "member.updated"
  | "member.removed"
  | "permissions.updated"
  | "moderation.updated";
export type Metrics = {
  connections: number;
  users: number;
  subscriptions: number;
  incoming: number;
  outgoing: number;
  incomingPerSecond: number;
  outgoingPerSecond: number;
  incomingBytes: number;
  outgoingBytes: number;
  dropped: number;
  heartbeatFailures: number;
  rateLimited: number;
  handshakes: number;
  resumed: number;
  rss: number;
  cpuUserMicros: number;
  cpuSystemMicros: number;
  eventLoopP95Ms: number;
  queuedBytes: number;
  maxQueuedBytes: number;
  writeMs: number;
  messageWrites: number;
  messageDbOps: number;
  messageDbMs: number;
  deliveryMs: number;
};
export type ServerPayloads = {
  "connection.ready": { connectionId: string; userId: string };
  "connection.resumed": Record<string, never>;
  "connection.resync_required": { channel: string };
  "connection.error": { code: number; message: string };
  "connection.pong": { metrics: Metrics };
  "channel.subscribed": { channel: string; cursor: number };
  "channel.unsubscribed": { channel: string };
  "message.ack": { clientMessageId: string; id: number; created: number };
  "typing.updated": { channel: string; names: string[] };
  "presence.updated": {
    people: { id: string; status: string; lastOnline?: number }[];
  };
  // Each visible person's WebSocket round trip to the server, in milliseconds.
  "latency.updated": { people: { id: string; ms: number }[] };
  "inbox.updated": { directMessages: DirectMessage[] };
  "activity.updated": { channels: { id: string; unread: number }[] };
  "notifications.updated": { notices: Notice[]; cursor: number };
  "voice.state": {
    expired?: boolean;
    signalCursor?: number;
    rooms?: RoomMember[];
    peer?: string;
    room?: string;
    voice?: Participant[] | null;
    moved?: boolean;
    signals?: Signal[];
  };
  ack: Record<string, never>;
  error: { code: number; message: string };
} & { [K in ChangeType]: ChatPayload } & {
  [K in InvalidationType]: Record<string, never>;
};

export type ServerType = keyof ServerPayloads;
export type ServerEvent<K extends ServerType = ServerType> =
  K extends ServerType
    ? {
        version: typeof VERSION;
        type: K;
        eventId: string;
        timestamp: number;
        requestId?: string;
        payload: ServerPayloads[K];
      }
    : never;

export function reconnectDelay(
  attempt: number,
  maximum: number,
  random = Math.random(),
) {
  const delay = Math.min(maximum, 400 * 2 ** Math.min(attempt, 16));
  return Math.round(delay * (0.5 + random * 0.5));
}
