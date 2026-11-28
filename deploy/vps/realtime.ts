import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { Server, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  MAX_BUFFERED_BYTES,
  MAX_FRAME_BYTES,
  MAX_SUBSCRIPTIONS,
  SUBPROTOCOL,
  VERSION,
  type ChangeType,
  type ClientEvent,
  type Metrics,
  type ServerEvent,
  type ServerPayloads,
  type ServerType,
} from "../../lib/realtime-protocol.ts";
import { parseClientEvent } from "../../lib/realtime-validation.ts";

type Invalidation = Extract<
  ServerType,
  | `${string}.updated`
  | `${string}.deleted`
  | `${string}.created`
  | "member.removed"
>;
type WorkspaceChange = Extract<
  Invalidation,
  | "workspace.updated"
  | "channel.created"
  | "channel.updated"
  | "channel.deleted"
  | "server.updated"
  | "member.updated"
  | "member.removed"
  | "permissions.updated"
  | "moderation.updated"
>;
const securityWrites = new Set([
  "admin",
  "moderate",
  "block",
  "logout",
  "dm",
  "signin-with-chatgpt",
  "enroll",
]);
const adminChanges: Record<string, WorkspaceChange> = {
  channel: "channel.created",
  "channel:edit": "channel.updated",
  channel_delete: "channel.deleted",
  "member:remove": "member.removed",
  member: "permissions.updated",
  role: "permissions.updated",
  account: "member.updated",
  revoke: "permissions.updated",
  server: "server.updated",
  server_delete: "server.updated",
  order: "channel.updated",
  server_background: "server.updated",
};
const presenceGrace = 5_000;
const typingLifetime = 5_000;
const flag = {
  auth: 1,
  inbox: 2,
  activity: 4,
  people: 8,
  notices: 16,
  rooms: 32,
  voice: 64,
  renew: 128,
} as const;
const initial =
  flag.inbox |
  flag.activity |
  flag.people |
  flag.notices |
  flag.rooms |
  flag.voice |
  flag.renew;

type Subscription = {
  cursor: number;
  authorized: boolean;
  requestedBy?: string;
};
type Sync = {
  expired?: boolean;
  cursor?: number;
  more?: boolean;
  resync?: boolean;
  changes?: ({ kind: ChangeType; time: number } & Omit<
    ServerPayloads[ChangeType],
    "channel" | "cursor"
  > & { id: number })[];
  directMessages?: ServerPayloads["inbox.updated"]["directMessages"];
  channels?: ServerPayloads["activity.updated"]["channels"];
  servers?: string[];
  people?: ServerPayloads["presence.updated"]["people"];
  notices?: ServerPayloads["notifications.updated"]["notices"];
  noticeCursor?: number;
  moreNotices?: boolean;
  rooms?: ServerPayloads["voice.state"]["rooms"];
  room?: string;
  voice?: ServerPayloads["voice.state"]["voice"];
  signals?: ServerPayloads["voice.state"]["signals"];
  signalCursor?: number;
  moreSignals?: boolean;
  moved?: boolean;
};
type Client = {
  ws: WebSocket;
  id: string;
  uid: string;
  cookie: string;
  alive: boolean;
  idle: boolean;
  resumed: boolean;
  resumeId?: string;
  lastFrame: number;
  tokens: number;
  jobs: number;
  tail: Promise<void>;
  flushing: boolean;
  timer?: ReturnType<typeof setTimeout>;
  changes: Set<WorkspaceChange>;
  dirty: Set<string>;
  subscriptions: Map<string, Subscription>;
  channels: Set<string>;
  servers: Set<string>;
  dms: Set<string>;
  flags: number;
  typing: Map<string, { name: string; expires: number }>;
  notices: number | "latest";
  voice?: { channel: string; peer: string; cursor: number };
  // Round trip of the WebSocket ping/pong heartbeat, smoothed, in milliseconds.
  rtt?: number;
  pingSent?: number;
  // People this connection may see, from its latest presence sync.
  people: Set<string>;
  latencySent?: string;
};
type Options = {
  origin: string;
  upstream: string;
  enabled?: boolean;
  heartbeatMs?: number;
  maxConnections?: number;
  maxPerUser?: number;
};

function code(status: number) {
  return status === 401 || status === 403
    ? "Your session or permissions have changed."
    : status === 404
      ? "That resource is unavailable."
      : status === 429
        ? "Please slow down."
        : "The service could not complete the request.";
}

export function outboundPolicy(
  bufferedBytes: number,
  frameBytes: number,
  ephemeral: boolean,
) {
  const limit = ephemeral ? MAX_BUFFERED_BYTES / 2 : MAX_BUFFERED_BYTES;
  return bufferedBytes + frameBytes <= limit
    ? "send"
    : ephemeral
      ? "drop"
      : "disconnect";
}

export function installRealtime(server: Server, options: Options) {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false,
  });
  const clients = new Set<Client>();
  const users = new Map<string, Set<Client>>();
  const departing = new Map<string, { until: number; idle: boolean }>();
  const subscribers = new Map<string, Set<Client>>();
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();
  let pending = 0;
  let generation = 0;
  let writes = 0;
  let stopping = false;
  let sequence = 0;
  let voiceExpiry = Infinity;
  let barrier = Promise.resolve();
  let releaseBarrier: (() => void) | undefined;
  const instance = randomUUID();
  const stats = {
    incoming: 0,
    outgoing: 0,
    incomingBytes: 0,
    outgoingBytes: 0,
    dropped: 0,
    heartbeatFailures: 0,
    rateLimited: 0,
    handshakes: 0,
    resumed: 0,
    maxQueuedBytes: 0,
    writeMs: 0,
    messageWrites: 0,
    messageDbOps: 0,
    messageDbMs: 0,
    deliveryMs: 0,
  };
  let sample = {
    received: 0,
    sent: 0,
    time: Date.now(),
    inRate: 0,
    outRate: 0,
  };
  const sampleTimer = setInterval(() => {
    const now = Date.now();
    const seconds = (now - sample.time) / 1000;
    sample = {
      received: stats.incoming,
      sent: stats.outgoing,
      time: now,
      inRate: (stats.incoming - sample.received) / seconds,
      outRate: (stats.outgoing - sample.sent) / seconds,
    };
  }, 1_000).unref();

  // At most one flush and one command per connection can reach this FIFO.
  const waiters: (() => void)[] = [];
  let activeRequests = 0;
  async function upstream<T extends object = { error?: string }>(
    cookie: string,
    path: string,
    input?: object,
  ) {
    if (activeRequests >= 32)
      await new Promise<void>((resolve) => waiters.push(resolve));
    else activeRequests++;
    try {
      if (stopping) throw new Error("Server shutting down");
      const response = await fetch(options.upstream + "/api/ra/" + path, {
        redirect: "manual",
        headers: {
          cookie,
          origin: options.origin,
          ...(input ? { "content-type": "application/json" } : {}),
        },
        ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
        signal: AbortSignal.timeout(8_000),
      });
      const data = (await response.json().catch(() => ({}))) as T & {
        error?: string;
      };
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        data,
      };
    } finally {
      const next = waiters.shift();
      if (next) next();
      else activeRequests--;
    }
  }

  function metrics(): Metrics {
    const cpu = process.cpuUsage();
    return {
      ...stats,
      connections: clients.size,
      users: users.size,
      subscriptions: Array.from(subscribers.values()).reduce(
        (sum, group) => sum + group.size,
        0,
      ),
      incomingPerSecond: sample.inRate,
      outgoingPerSecond: sample.outRate,
      rss: process.memoryUsage.rss(),
      cpuUserMicros: cpu.user,
      cpuSystemMicros: cpu.system,
      eventLoopP95Ms: eventLoop.percentile(95) / 1e6,
      queuedBytes: Array.from(clients).reduce(
        (sum, client) => sum + client.ws.bufferedAmount,
        0,
      ),
    };
  }

  function send<K extends ServerType>(
    client: Client,
    type: K,
    payload: ServerPayloads[K],
    requestId?: string,
    ephemeral = false,
    identity?: { id: string; timestamp: number },
  ) {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    const message = JSON.stringify({
      version: VERSION,
      type,
      eventId: identity?.id ?? instance + "/" + ++sequence,
      timestamp: identity?.timestamp ?? Date.now(),
      requestId,
      payload,
    } as ServerEvent<K>);
    const bytes = Buffer.byteLength(message);
    const queued = client.ws.bufferedAmount + bytes;
    const policy = outboundPolicy(client.ws.bufferedAmount, bytes, ephemeral);
    if (policy !== "send") {
      stats.dropped++;
      if (policy === "disconnect") client.ws.terminate();
      return false;
    }
    stats.outgoing++;
    stats.outgoingBytes += bytes;
    stats.maxQueuedBytes = Math.max(stats.maxQueuedBytes, queued);
    client.ws.send(message, (error) => {
      if (error) client.ws.terminate();
    });
    return true;
  }

  function error(
    client: Client,
    status: number,
    message: string,
    requestId?: string,
  ) {
    send(client, "error", { code: status, message }, requestId);
  }

  function publishTyping(channel: string) {
    if (writes) return;
    const group = subscribers.get(channel);
    if (!group) return;
    const names = new Map<string, string>();
    for (const item of group) {
      const entry = item.typing.get(channel);
      if (entry && entry.expires > Date.now()) names.set(item.uid, entry.name);
    }
    for (const item of group) {
      if (item.subscriptions.get(channel)?.authorized) {
        send(
          item,
          "typing.updated",
          {
            channel,
            names: Array.from(names)
              .filter(([uid]) => uid !== item.uid)
              .slice(0, 12)
              .map(([, name]) => name),
          },
          undefined,
          true,
        );
      }
    }
  }

  function removeSubscription(client: Client, channel: string) {
    client.subscriptions.delete(channel);
    client.dirty.delete(channel);
    const group = subscribers.get(channel);
    group?.delete(client);
    if (!group?.size) subscribers.delete(channel);
    if (client.typing.delete(channel)) publishTyping(channel);
  }

  function subscribe(
    client: Client,
    channel: string,
    cursor: number,
    requestedBy?: string,
  ) {
    if (
      !client.subscriptions.has(channel) &&
      client.subscriptions.size >= MAX_SUBSCRIPTIONS
    ) {
      error(client, 429, "Too many channel subscriptions.", requestedBy);
      return;
    }
    client.subscriptions.set(channel, {
      cursor,
      authorized: false,
      requestedBy,
    });
    const group = subscribers.get(channel) ?? new Set<Client>();
    group.add(client);
    subscribers.set(channel, group);
    client.dirty.add(channel);
    schedule(client);
  }

  function schedule(client: Client, flags = 0) {
    client.flags |= flags;
    if (
      !client.resumed ||
      client.flushing ||
      client.timer ||
      stopping ||
      writes
    )
      return;
    client.timer = setTimeout(() => {
      client.timer = undefined;
      void flush(client);
    }, 12);
  }

  function stillCurrent(client: Client, epoch: number) {
    return (
      clients.has(client) &&
      generation === epoch &&
      !writes &&
      client.ws.readyState === WebSocket.OPEN
    );
  }

  async function syncChannel(client: Client, channel: string, epoch: number) {
    const sub = client.subscriptions.get(channel);
    if (!sub) return;
    const query = new URLSearchParams({ channel, after: String(sub.cursor) });
    const response = await upstream<Sync>(client.cookie, "realtime?" + query);
    if (
      !stillCurrent(client, epoch) ||
      sub !== client.subscriptions.get(channel)
    )
      return;
    if (response.status === 404 || response.data.resync) {
      removeSubscription(client, channel);
      if (response.status === 404 && sub.requestedBy) {
        error(client, 404, code(404), sub.requestedBy);
        send(client, "connection.resync_required", { channel });
      } else {
        send(
          client,
          "connection.resync_required",
          { channel },
          sub.requestedBy,
        );
      }
      return;
    }
    if (!response.ok) return syncFailure(client, response.status);
    const data = response.data;
    for (const change of data.changes ?? []) {
      const type = change.message.deleted ? "message.deleted" : change.kind;
      stats.deliveryMs = Math.max(0, Date.now() - change.time);
      if (
        !send(
          client,
          type,
          { channel, cursor: change.id, message: change.message },
          undefined,
          false,
          { id: "chat/" + change.id, timestamp: change.time },
        )
      )
        return;
    }
    sub.cursor = data.cursor ?? sub.cursor;
    if (!sub.authorized) {
      sub.authorized = true;
      send(
        client,
        "channel.subscribed",
        { channel, cursor: sub.cursor },
        sub.requestedBy,
      );
      sub.requestedBy = undefined;
      publishTyping(channel);
    }
    if (data.more) client.dirty.add(channel);
  }

  function syncFailure(client: Client, status: number) {
    if (status === 401 || status === 403) {
      send(client, "connection.error", { code: status, message: code(status) });
      client.ws.close(4401, "Session expired");
    } else {
      client.ws.close(1013, "Synchronization unavailable");
    }
  }

  async function syncState(client: Client, flags: number, epoch: number) {
    const params = new URLSearchParams();
    for (const [name, bit] of Object.entries(flag)) {
      if (
        flags & bit &&
        ["inbox", "people", "activity", "rooms", "renew"].includes(name)
      ) {
        params.set(name === "inbox" ? "dms" : name, "1");
      }
    }
    if (flags & flag.notices) params.set("notices", String(client.notices));
    const liveVoice = client.voice;
    if (flags & flag.voice && liveVoice) {
      params.set("peer", liveVoice.peer);
      params.set("signal", String(liveVoice.cursor));
    }
    if (!params.size && !(flags & flag.auth)) return;
    const response = await upstream<Sync>(client.cookie, "realtime?" + params);
    if (!stillCurrent(client, epoch)) return;
    if (!response.ok) return syncFailure(client, response.status);
    const data = response.data;
    if (data.channels) {
      client.channels = new Set(data.channels.map((channel) => channel.id));
      client.servers = new Set(data.servers);
      send(client, "activity.updated", { channels: data.channels });
    }
    if (data.directMessages) {
      client.dms = new Set(data.directMessages.map((dm) => dm.id));
      send(client, "inbox.updated", {
        directMessages: data.directMessages.map((dm) => ({
          ...dm,
          participants: dm.participants.map((person) =>
            visiblePresence(person),
          ),
        })),
      });
    }
    if (data.people) {
      client.people = new Set(data.people.map((person) => person.id));
      send(client, "presence.updated", {
        people: data.people.map(visiblePresence),
      });
      sendLatency(client, latencySnapshot());
    }
    if (data.noticeCursor !== undefined) {
      const firstBookmark = client.notices === "latest";
      client.notices = data.noticeCursor;
      if (firstBookmark || data.notices?.length) {
        send(client, "notifications.updated", {
          cursor: data.noticeCursor,
          notices: data.notices ?? [],
        });
      }
      if (data.moreNotices) schedule(client, flag.notices);
    }
    if (data.rooms) send(client, "voice.state", { rooms: data.rooms });
    if (liveVoice && client.voice === liveVoice && "voice" in data) {
      if (data.voice === null) client.voice = undefined;
      // Split RTC frames so several candidate or SDP batches cannot exceed the outbound budget.
      // Only the last frame advances past filtered senders.
      const signals = data.signals ?? [];
      send(client, "voice.state", {
        peer: liveVoice.peer,
        room: data.room,
        moved: data.moved,
        voice: data.voice,
        expired: data.expired,
        ...(signals.length ? {} : { signalCursor: data.signalCursor }),
      });
      for (const [index, signal] of signals.entries()) {
        if (
          !send(client, "voice.state", {
            peer: liveVoice.peer,
            signals: [signal],
            signalCursor:
              index === signals.length - 1 ? data.signalCursor : signal.id,
          })
        )
          return;
      }
      liveVoice.cursor = data.signalCursor ?? liveVoice.cursor;
      if (data.moreSignals) schedule(client, flag.voice);
    }
  }

  async function flush(client: Client) {
    if (client.flushing || !clients.has(client) || writes) return;
    client.flushing = true;
    const epoch = generation;
    const channels = Array.from(client.dirty);
    client.dirty.clear();
    const flags = client.flags;
    client.flags = 0;
    try {
      // Acknowledge/replay chat before computing auxiliary snapshots.
      for (const channel of channels) {
        if (!stillCurrent(client, epoch)) break;
        await syncChannel(client, channel, epoch);
      }
      if (stillCurrent(client, epoch) && flags)
        await syncState(client, flags, epoch);
      if (!stillCurrent(client, epoch)) {
        for (const channel of channels) {
          if (client.subscriptions.has(channel)) client.dirty.add(channel);
        }
        client.flags |= flags;
        return;
      }
      for (const type of client.changes) send(client, type, {});
      client.changes.clear();
      if (client.resumeId && !client.dirty.size && !client.flags) {
        send(client, "connection.resumed", {}, client.resumeId);
        client.resumeId = undefined;
      }
    } catch {
      syncFailure(client, 503);
    } finally {
      client.flushing = false;
      if (client.flags || client.dirty.size || client.changes.size)
        schedule(client);
    }
  }

  function visiblePresence<T extends { id: string; status: string }>(
    person: T,
  ): T {
    const devices = users.get(person.id);
    const grace = departing.get(person.id);
    const connected = !!devices?.size || !!grace;
    const idle = devices?.size
      ? Array.from(devices).every((client) => client.idle)
      : grace?.idle;
    const status = !connected
      ? "offline"
      : idle && person.status === "online"
        ? "idle"
        : person.status;
    return { ...person, status };
  }

  // Each person's best round trip across their connected devices.
  function latencySnapshot() {
    const snapshot = new Map<string, number>();
    for (const [uid, devices] of users) {
      let best: number | undefined;
      for (const device of devices)
        if (
          device.rtt !== undefined &&
          (best === undefined || device.rtt < best)
        )
          best = device.rtt;
      if (best !== undefined) snapshot.set(uid, Math.round(best));
    }
    return snapshot;
  }

  function sendLatency(client: Client, snapshot: Map<string, number>) {
    if (!client.resumed) return;
    const people: { id: string; ms: number }[] = [];
    for (const [id, ms] of snapshot)
      if (client.people.has(id) || id === client.uid) people.push({ id, ms });
    const frame = JSON.stringify(people);
    if (frame === client.latencySent) return;
    client.latencySent = frame;
    send(client, "latency.updated", { people });
  }

  function measure(client: Client) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    client.pingSent = performance.now();
    client.ws.ping();
  }

  function updatePresence() {
    for (const connection of clients) schedule(connection, flag.people);
  }

  function committed(path: string, headers: Pick<Headers, "get">) {
    const channel = headers.get("x-rarrcord-chat");
    const created = headers.get("x-rarrcord-created") === "1";
    const read = headers.get("x-rarrcord-read");
    const target = headers.get("x-rarrcord-signal");
    const admin = headers.get("x-rarrcord-admin");
    const server = headers.get("x-rarrcord-server");
    const targetUsers = new Set<string>(
      JSON.parse(decodeURIComponent(headers.get("x-rarrcord-users") ?? "[]")),
    );
    if (channel) {
      for (const connection of subscribers.get(channel) ?? []) {
        connection.dirty.add(channel);
        schedule(connection);
      }
      for (const connection of clients) {
        if (connection.channels.has(channel)) {
          schedule(
            connection,
            flag.activity |
              (connection.dms.has(channel) ? flag.inbox : 0) |
              (created ? flag.notices : 0),
          );
        }
      }
    }
    if (read) {
      for (const connection of users.get(decodeURIComponent(read)) ?? [])
        schedule(connection, flag.activity | flag.inbox);
    }
    if (target) {
      for (const connection of clients) {
        if (connection.voice?.peer === target) schedule(connection, flag.voice);
      }
    }
    if (
      ["voice", "move", "admin", "moderate", "logout", "block"].includes(path)
    ) {
      for (const connection of clients)
        schedule(connection, flag.rooms | flag.voice);
    }
    if (
      [
        "profile",
        "avatar",
        "enroll",
        "dm",
        "admin",
        "moderate",
        "applogo",
        "servericon",
        "serverbackground",
      ].includes(path)
    ) {
      const type =
        path === "admin"
          ? (adminChanges[admin ?? ""] ?? "workspace.updated")
          : path === "moderate"
            ? "moderation.updated"
            : path === "dm"
              ? "channel.created"
              : path === "profile" || path === "enroll" || path === "avatar"
                ? "member.updated"
                : "workspace.updated";
      for (const connection of clients) {
        if (
          targetUsers.size &&
          path === "dm" &&
          !targetUsers.has(connection.uid)
        )
          continue;
        if (
          server &&
          !connection.servers.has(server) &&
          !targetUsers.has(connection.uid)
        )
          continue;
        connection.changes.add(type);
        schedule(
          connection,
          flag.inbox | flag.activity | flag.people | flag.notices,
        );
      }
    }
  }

  // Invalidate in-flight authorization reads before forwarding any permission-changing HTTP request.
  // While these writes run, the gateway serves no subscription payloads.
  function beginWrite(path: string) {
    if (!securityWrites.has(path)) return () => {};
    generation++;
    if (++writes === 1)
      barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
    for (const client of clients) {
      for (const [channel, sub] of client.subscriptions) {
        sub.authorized = false;
        client.dirty.add(channel);
      }
      client.typing.clear();
      client.flags |= flag.auth | flag.people | flag.rooms | flag.voice;
    }
    let finished = false;
    return () => {
      if (finished || stopping) return;
      finished = true;
      if (--writes !== 0) return;
      releaseBarrier?.();
      for (const client of clients) schedule(client);
    };
  }

  function remove(client: Client) {
    if (!clients.delete(client)) return;
    clearTimeout(client.timer);
    if (client.voice) voiceExpiry = Date.now() + 46_000;
    for (const channel of client.subscriptions.keys())
      removeSubscription(client, channel);
    const devices = users.get(client.uid);
    devices?.delete(client);
    if (!devices?.size) {
      users.delete(client.uid);
      if (departing.size >= (options.maxConnections ?? 1000)) {
        const oldest = departing.keys().next().value;
        if (oldest) departing.delete(oldest);
        updatePresence();
      }
      departing.set(client.uid, {
        until: Date.now() + presenceGrace,
        idle: client.idle,
      });
    } else {
      updatePresence();
    }
  }

  async function handle(client: Client, event: ClientEvent) {
    while (writes) await barrier;
    if (!clients.has(client) || client.ws.readyState !== WebSocket.OPEN) return;
    const { type, requestId, payload } = event;
    if (type === "connection.resume") {
      if (client.resumed)
        return error(client, 409, "Already synchronized.", requestId);
      client.resumed = true;
      client.resumeId = requestId;
      client.notices = payload.notices;
      client.voice = payload.voice;
      stats.resumed++;
      for (const item of payload.subscriptions)
        subscribe(client, item.channel, item.cursor);
      schedule(client, initial);
      // Take a first latency sample now instead of waiting for the heartbeat.
      measure(client);
      return;
    }
    if (type === "connection.ping") {
      return void send(
        client,
        "connection.pong",
        { metrics: metrics() },
        requestId,
      );
    }
    if (!client.resumed)
      return error(client, 409, "Synchronize first.", requestId);

    switch (type) {
      case "channel.subscribe":
        return subscribe(client, payload.channel, payload.cursor, requestId);
      case "channel.unsubscribe":
        removeSubscription(client, payload.channel);
        return void send(client, "channel.unsubscribed", payload, requestId);
      case "voice.sync":
        // The browser repeats the replay after Call is installed and uses its processed mailbox cursor.
        if (
          client.voice?.peer === payload.peer &&
          client.voice.channel === payload.channel
        ) {
          client.voice = payload;
          schedule(client, flag.voice);
        }
        return void send(client, "ack", {}, requestId);
      case "presence.update":
        if (client.idle !== payload.idle) {
          client.idle = payload.idle;
          updatePresence();
        }
        return void send(client, "ack", {}, requestId);
      case "typing.stop":
        if (client.typing.delete(payload.channel))
          publishTyping(payload.channel);
        return void send(client, "ack", {}, requestId);
      case "typing.start": {
        const { channel } = payload;
        const sub = client.subscriptions.get(channel);
        if (!sub?.authorized) return error(client, 404, code(404), requestId);
        const now = Date.now();
        const previous = client.typing.get(channel);
        if (previous && previous.expires - now > typingLifetime - 2_000) {
          return void send(client, "ack", {}, requestId);
        }
        const epoch = generation;
        const access = await upstream<{ name: string }>(
          client.cookie,
          "realtime-access?" + new URLSearchParams({ channel, typing: "1" }),
        );
        if (
          !access.ok ||
          !stillCurrent(client, epoch) ||
          !sub.authorized ||
          sub !== client.subscriptions.get(channel)
        ) {
          return error(
            client,
            access.ok ? 403 : access.status,
            code(access.ok ? 403 : access.status),
            requestId,
          );
        }
        client.typing.set(channel, {
          name: access.data.name,
          expires: now + typingLifetime,
        });
        if (!previous) publishTyping(channel);
        return void send(client, "ack", {}, requestId);
      }
    }

    let path: string;
    let input: object;
    switch (type) {
      case "message.create":
        path = "message";
        input = { ...payload, action: "send" };
        break;
      case "message.update":
        path = "message";
        input = { ...payload, action: "edit" };
        break;
      case "message.delete":
        path = "message";
        input = { ...payload, action: "delete" };
        break;
      case "message.pin":
        path = "message";
        input = { ...payload, action: "pin" };
        break;
      case "message.report":
        path = "message";
        input = { ...payload, action: "report" };
        break;
      case "message.read":
        path = "read";
        input = payload;
        break;
      case "reaction.add":
      case "reaction.remove":
        path = "message";
        input = {
          ...payload,
          action: "react",
          remove: type === "reaction.remove",
        };
        break;
      case "voice.join":
      case "voice.leave":
      case "voice.media":
        path = "voice";
        input = { ...payload, action: type.slice(6), realtime: true };
        break;
      case "rtc.offer":
      case "rtc.answer":
        path = "signal";
        input = {
          ...payload,
          data: { type: "description", value: payload.value },
        };
        break;
      case "rtc.ice_candidate":
        path = "signal";
        input = {
          ...payload,
          data: { type: "candidates", values: payload.values },
        };
        break;
      case "rtc.control":
        path = "signal";
        input = payload;
        break;
    }
    const began = performance.now();
    const response = await upstream<ServerPayloads["message.ack"]>(
      client.cookie,
      path,
      input,
    );
    if (!response.ok) {
      if (response.status === 401) return syncFailure(client, response.status);
      return error(
        client,
        response.status,
        response.data.error ?? code(response.status),
        requestId,
      );
    }
    if (type === "voice.join" && clients.has(client))
      client.voice = { ...payload, cursor: 0 };
    if (type === "voice.leave" && client.voice?.peer === payload.peer)
      client.voice = undefined;
    if (type === "message.create") {
      if (client.typing.delete(payload.channel)) publishTyping(payload.channel);
      if (response.headers.get("x-rarrcord-created") === "1") {
        stats.writeMs = performance.now() - began;
        stats.messageWrites++;
        stats.messageDbOps += Number(
          response.headers.get("x-rarrcord-db-ops") ?? 0,
        );
        stats.messageDbMs = Number(
          response.headers.get("x-rarrcord-db-ms") ?? 0,
        );
      }
      send(client, "message.ack", response.data, requestId);
    } else {
      send(client, "ack", {}, requestId);
    }
    committed(path, response.headers);
  }

  function reject(socket: Duplex, status: number, reason: string) {
    socket.end(
      "HTTP/1.1 " +
        status +
        " " +
        reason +
        "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  }

  server.on(
    "upgrade",
    async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const socketError = () => socket.destroy();
      socket.on("error", socketError);
      if (!options.enabled || stopping || request.url !== "/ws")
        return reject(socket, 404, "Not Found");
      if (request.headers.origin !== options.origin)
        return reject(socket, 403, "Forbidden");
      if (
        !request.headers["sec-websocket-protocol"]
          ?.split(/,\s*/)
          .includes(SUBPROTOCOL)
      )
        return reject(socket, 426, "Upgrade Required");
      const cookie = request.headers.cookie;
      if (!cookie) return reject(socket, 401, "Unauthorized");
      if (
        pending >= 32 ||
        clients.size + pending >= (options.maxConnections ?? 1000)
      ) {
        return reject(socket, 503, "Service Unavailable");
      }
      pending++;
      try {
        while (writes) await barrier;
        const epoch = generation;
        const response = await upstream<{
          active?: boolean;
          user?: { id: string };
        }>(cookie, "session");
        if (epoch !== generation || writes)
          return reject(socket, 503, "Service Unavailable");
        if (response.status === 429)
          return reject(socket, 429, "Too Many Requests");
        if (response.status >= 500)
          return reject(socket, 503, "Service Unavailable");
        if (
          !response.ok ||
          !response.data.active ||
          typeof response.data.user?.id !== "string"
        ) {
          return reject(socket, 401, "Unauthorized");
        }
        const uid = response.data.user.id as string;
        const connections = users.get(uid) ?? new Set<Client>();
        if (connections.size >= (options.maxPerUser ?? 6))
          return reject(socket, 429, "Too Many Requests");
        socket.removeListener("error", socketError);
        if (stopping || socket.destroyed) return;
        sockets.handleUpgrade(request, socket, head, (ws) => {
          const client: Client = {
            ws,
            id: randomUUID(),
            uid,
            cookie,
            alive: true,
            idle: false,
            resumed: false,
            notices: "latest",
            lastFrame: Date.now(),
            tokens: 40,
            jobs: 0,
            tail: Promise.resolve(),
            flushing: false,
            flags: 0,
            changes: new Set(),
            dirty: new Set(),
            subscriptions: new Map(),
            channels: new Set(),
            servers: new Set(),
            dms: new Set(),
            typing: new Map(),
            people: new Set(),
          };
          stats.handshakes++;
          clients.add(client);
          connections.add(client);
          users.set(uid, connections);
          departing.delete(uid);
          updatePresence();
          ws.on("pong", () => {
            client.alive = true;
            if (client.pingSent === undefined) return;
            const sample = performance.now() - client.pingSent;
            client.pingSent = undefined;
            client.rtt =
              client.rtt === undefined
                ? sample
                : client.rtt * 0.6 + sample * 0.4;
          });
          ws.on("error", () => ws.terminate());
          ws.once("close", () => remove(client));
          ws.on("message", (data, binary) => {
            const bytes = Buffer.isBuffer(data)
              ? data.length
              : Buffer.byteLength(String(data));
            stats.incoming++;
            stats.incomingBytes += bytes;
            const now = Date.now();
            client.tokens = Math.min(
              40,
              client.tokens + (now - client.lastFrame) / 100,
            );
            client.lastFrame = now;
            client.tokens -= 1;
            if (client.tokens < 0 || client.jobs >= 24) {
              stats.rateLimited++;
              error(client, 429, "Please slow down.");
              ws.close(4429, "Rate limit");
              return;
            }
            const event = binary ? undefined : parseClientEvent(String(data));
            if (!event) return error(client, 400, "Invalid protocol event.");
            client.jobs++;
            client.tail = client.tail
              .then(() => handle(client, event))
              .catch(() => {
                error(client, 503, code(503), event.requestId);
              })
              .finally(() => {
                client.jobs--;
              });
          });
          send(client, "connection.ready", {
            connectionId: client.id,
            userId: uid,
          });
        });
      } catch {
        reject(socket, 503, "Service Unavailable");
      } finally {
        pending--;
      }
    },
  );

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive || !client.resumed) {
        stats.heartbeatFailures++;
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      measure(client);
      schedule(
        client,
        flag.auth | (client.voice ? flag.voice | flag.renew : 0),
      );
    }
    const snapshot = latencySnapshot();
    for (const client of clients) sendLatency(client, snapshot);
    // Existing voice leases survive a brief reconnect. Refresh sidebars once a disconnected lease can expire.
    if (voiceExpiry <= Date.now()) {
      voiceExpiry = Infinity;
      for (const client of clients) schedule(client, flag.rooms | flag.voice);
    }
  }, options.heartbeatMs ?? 12_000).unref();
  const ephemeralClock = setInterval(() => {
    const now = Date.now();
    let presenceChanged = false;
    for (const [uid, value] of departing) {
      if (value.until <= now) {
        departing.delete(uid);
        presenceChanged = true;
      }
    }
    if (presenceChanged) updatePresence();
    const typingChanged = new Set<string>();
    for (const client of clients) {
      for (const [channel, value] of client.typing) {
        if (value.expires <= now) {
          client.typing.delete(channel);
          typingChanged.add(channel);
        }
      }
    }
    for (const channel of typingChanged) publishTyping(channel);
  }, 500).unref();

  const operations = setInterval(() => {
    if (clients.size)
      console.info(JSON.stringify({ event: "realtime.metrics", ...metrics() }));
  }, 60_000).unref();

  return {
    beginWrite,
    committed,
    metrics,
    isSecurityWrite: (path: string) => securityWrites.has(path),
    close() {
      stopping = true;
      releaseBarrier?.();
      writes = 0;
      for (const timer of [sampleTimer, heartbeat, ephemeralClock, operations])
        clearInterval(timer);
      eventLoop.disable();
      for (const client of clients) client.ws.close(1012, "Service restarting");
      setTimeout(() => {
        for (const client of clients) client.ws.terminate();
        sockets.close();
      }, 1_000).unref();
    },
  };
}
