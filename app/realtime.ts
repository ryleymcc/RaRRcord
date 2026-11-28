import {
  MAX_FRAME_BYTES,
  SUBPROTOCOL,
  VERSION,
  reconnectDelay,
  type ClientPayloads,
  type ClientType,
  type ServerEvent,
} from "../lib/realtime-protocol.ts";

export type ConnectionStatus =
  "Connected" | "Reconnecting" | "Disconnected" | "Synchronizing";
type Pending = {
  frame: string;
  sent: boolean;
  retry: boolean;
  resolve: (event: ServerEvent) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

export class RealtimeClient {
  private socket?: WebSocket;
  private user?: string;
  private attempt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private pending = new Map<string, Pending>();
  private subscriptions = new Map<string, number>();
  private synchronized?: string;
  private notices: number | "latest" = "latest";
  private getVoice = (): ClientPayloads["connection.resume"]["voice"] =>
    undefined;
  private lastSeen = 0;
  private idle = false;
  private state: ConnectionStatus = "Disconnected";
  private resumed = false;
  private onEvent: (event: ServerEvent) => void = () => {};
  private onStatus: (status: ConnectionStatus) => void = () => {};
  private onAuthCheck: () => void = () => {};
  maxBackoffMs = 15_000;

  listen(handlers: {
    event: (event: ServerEvent) => void;
    status: (status: ConnectionStatus) => void;
    authCheck: () => void;
  }) {
    this.onEvent = handlers.event;
    this.onStatus = handlers.status;
    this.onAuthCheck = handlers.authCheck;
  }

  start(user: string, voice: typeof this.getVoice) {
    if (this.user === user) return;
    this.stop();
    this.user = user;
    this.getVoice = voice;
    window.addEventListener("online", this.wake);
    window.addEventListener("offline", this.offline);
    document.addEventListener("visibilitychange", this.visibility);
    this.connect();
  }

  stop() {
    this.user = undefined;
    clearTimeout(this.timer);
    clearInterval(this.watchdog);
    this.timer = undefined;
    this.resumed = false;
    this.synchronized = undefined;
    this.subscriptions.clear();
    this.notices = "latest";
    this.attempt = 0;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    for (const id of this.pending.keys()) this.fail(id, "The session ended.");
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.wake);
      window.removeEventListener("offline", this.offline);
      document.removeEventListener("visibilitychange", this.visibility);
    }
    this.status("Disconnected");
  }

  isConnected() {
    return this.resumed;
  }

  private status(state: ConnectionStatus) {
    if (this.state === state) return;
    this.state = state;
    this.onStatus(state);
  }

  private wake = () => {
    if (!this.user) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.socket || this.socket.readyState === WebSocket.CLOSED)
      this.connect();
    else if (this.resumed) {
      // A sleeping browser can report the TCP socket as open long after the proxy drops it.
      void this.request("connection.ping", {}, { timeout: 4_000 }).catch(() =>
        this.socket?.close(),
      );
    }
  };

  private offline = () => {
    this.socket?.close();
    this.status("Disconnected");
  };

  private visibility = () => {
    this.idle = document.hidden;
    if (!this.idle) this.wake();
    if (this.resumed)
      void this.request("presence.update", { idle: this.idle }).catch(() => {});
  };

  private connect() {
    if (!this.user) return;
    if (!navigator.onLine) return this.status("Disconnected");
    this.status(this.attempt ? "Reconnecting" : "Synchronizing");
    const url = new URL("/ws", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, SUBPROTOCOL);
    this.socket = socket;
    this.lastSeen = Date.now();
    this.watchdog = setInterval(() => {
      if (
        this.socket === socket &&
        Date.now() - this.lastSeen > (this.resumed ? 36_000 : 12_000)
      ) {
        socket.close();
      } else if (
        this.socket === socket &&
        this.resumed &&
        Date.now() - this.lastSeen > 16_000
      ) {
        void this.request("connection.ping", {}, { timeout: 4_000 }).catch(
          () => {
            if (this.socket === socket) socket.close();
          },
        );
      }
    }, 5_000);
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || typeof data !== "string") return;
      this.lastSeen = Date.now();
      let event: ServerEvent;
      try {
        event = JSON.parse(data) as ServerEvent;
      } catch {
        socket.close(1002);
        return;
      }
      if (
        event.version !== VERSION ||
        !event.payload ||
        typeof event.type !== "string"
      ) {
        socket.close(1002);
        return;
      }
      this.receive(event);
    };
    socket.onclose = ({ code }) => {
      if (this.socket !== socket || !this.user) return;
      this.socket = undefined;
      clearInterval(this.watchdog);
      this.resumed = false;
      for (const [id, job] of this.pending) {
        if (job.retry) job.sent = false;
        else this.fail(id, "The real-time connection was interrupted.");
      }
      if (code === 4401) {
        this.stop();
        this.onAuthCheck();
        return;
      }
      if (this.attempt === 2) this.onAuthCheck();
      this.status(navigator.onLine ? "Reconnecting" : "Disconnected");
      this.timer = setTimeout(
        () => this.connect(),
        reconnectDelay(this.attempt++, this.maxBackoffMs),
      );
    };
  }

  private receive(event: ServerEvent) {
    switch (event.type) {
      case "connection.ready": {
        if (event.payload.userId !== this.user) {
          this.stop();
          this.onAuthCheck();
          return;
        }
        this.status("Synchronizing");
        this.synchronized = this.subscriptions.keys().next().value;
        this.idle = document.hidden;
        void this.request(
          "connection.resume",
          {
            subscriptions: [...this.subscriptions].map(([channel, cursor]) => ({
              channel,
              cursor,
            })),
            notices: this.notices,
            voice: this.getVoice(),
          },
          { timeout: 30_000, beforeResume: true },
        ).catch(() => this.socket?.close());
        break;
      }
      case "connection.resumed":
        this.resumed = true;
        this.attempt = 0;
        this.status("Connected");
        this.syncSubscription();
        for (const job of this.pending.values()) if (!job.sent) this.send(job);
        if (this.idle) this.visibility();
        break;
      case "connection.error":
        if (event.payload.code === 401 || event.payload.code === 403) {
          this.stop();
          this.onAuthCheck();
          return;
        }
        break;
      case "message.created":
      case "message.updated":
      case "message.deleted":
      case "reaction.updated": {
        const { channel, cursor } = event.payload;
        const previous = this.subscriptions.get(channel);
        if (previous === undefined || cursor <= previous) return;
        this.subscriptions.set(channel, cursor);
        break;
      }
      case "channel.subscribed": {
        const { channel, cursor } = event.payload;
        const previous = this.subscriptions.get(channel);
        if (previous !== undefined && cursor > previous)
          this.subscriptions.set(channel, cursor);
        break;
      }
      case "notifications.updated":
        this.notices = event.payload.cursor;
        break;
    }
    if (event.requestId) {
      const job = this.pending.get(event.requestId);
      if (job) {
        if (event.type === "error")
          this.fail(event.requestId, event.payload.message);
        else {
          clearTimeout(job.timeout);
          this.pending.delete(event.requestId);
          job.resolve(event);
        }
      }
    }
    this.onEvent(event);
  }

  private fail(id: string, message: string) {
    const job = this.pending.get(id);
    if (!job) return;
    clearTimeout(job.timeout);
    this.pending.delete(id);
    job.reject(new Error(message));
  }

  private send(job: Pending) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (this.socket.bufferedAmount > 4 * MAX_FRAME_BYTES) {
      this.socket.close(4000);
      return;
    }
    this.socket.send(job.frame);
    job.sent = true;
  }

  request<K extends ClientType>(
    type: K,
    payload: ClientPayloads[K],
    options: { retry?: boolean; timeout?: number; beforeResume?: boolean } = {},
  ): Promise<ServerEvent> {
    const retry = type === "message.create" && options.retry === true;
    if (!this.user || (!retry && !options.beforeResume && !this.resumed)) {
      return Promise.reject(
        new Error("The real-time connection is unavailable."),
      );
    }
    if (this.pending.size >= 64)
      return Promise.reject(new Error("Too many pending requests."));
    const requestId = crypto.randomUUID();
    const frame = JSON.stringify({
      version: VERSION,
      type,
      requestId,
      payload,
    });
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => this.fail(requestId, "RaRRcord did not confirm the request."),
        options.timeout ?? (retry ? 60_000 : 12_000),
      );
      const job = { frame, sent: false, retry, resolve, reject, timeout };
      this.pending.set(requestId, job);
      if (this.resumed || options.beforeResume) this.send(job);
    });
  }

  subscribe(channel: string, cursor: number) {
    if (this.synchronized === channel) this.synchronized = undefined;
    this.subscriptions.clear();
    this.subscriptions.set(channel, cursor);
    this.syncSubscription();
    return () => {
      this.subscriptions.delete(channel);
      this.syncSubscription();
    };
  }

  private syncSubscription() {
    if (!this.resumed) return;
    const channel = this.subscriptions.keys().next().value;
    if (this.synchronized && this.synchronized !== channel) {
      void this.request("channel.unsubscribe", {
        channel: this.synchronized,
      }).catch(() => {});
    }
    if (this.synchronized !== channel && channel) {
      void this.request("channel.subscribe", {
        channel,
        cursor: this.subscriptions.get(channel) ?? 0,
      }).catch(() => {
        if (this.synchronized !== channel) return;
        this.onAuthCheck();
      });
    }
    this.synchronized = channel;
  }
}
