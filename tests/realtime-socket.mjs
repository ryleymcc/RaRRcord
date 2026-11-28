import { once } from "node:events";
import { WebSocket } from "ws";
import { SUBPROTOCOL, VERSION } from "../lib/realtime-protocol.ts";

export class SocketClient {
  frames = [];
  waiters = new Set();

  constructor(base, cookies, options = {}) {
    this.ws = new WebSocket(
      base.replace(/^https/, "wss") + "/ws",
      options.protocol ?? SUBPROTOCOL,
      {
        origin: options.origin ?? base,
        rejectUnauthorized: false,
        family: 4,
        headers: cookies?.length ? { cookie: cookies.join("; ") } : {},
        autoPong: options.autoPong ?? true,
      },
    );
    this.ws.on("error", () => {});
    this.ws.on("message", (frame) => {
      const event = JSON.parse(String(frame));
      this.frames.push(event);
      if (this.frames.length > 20_000) this.frames.shift();
      for (const waiter of this.waiters) waiter(event);
    });
  }

  close() {
    this.ws.terminate();
  }

  next(type, predicate = () => true, from = 0, timeout = 10_000) {
    const matches = (event) => event.type === type && predicate(event);
    const previous = this.frames.slice(from).find(matches);
    if (previous) return Promise.resolve(previous);
    return new Promise((resolve, reject) => {
      const wait = (event) => {
        if (!matches(event)) return;
        clearTimeout(timer);
        this.waiters.delete(wait);
        resolve(event);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(wait);
        reject(
          new Error(
            "Timed out waiting for " +
              type +
              ". Received " +
              this.frames
                .slice(-10)
                .map((event) => event.type)
                .join(", "),
          ),
        );
      }, timeout);
      this.waiters.add(wait);
    });
  }

  emit(type, payload, requestId = crypto.randomUUID()) {
    this.ws.send(
      JSON.stringify({ version: VERSION, requestId, type, payload }),
    );
    return requestId;
  }

  ask(type, payload, response = "ack") {
    const from = this.frames.length;
    const requestId = this.emit(type, payload);
    return this.next(response, (event) => event.requestId === requestId, from);
  }

  async connect({ subscriptions = [], notices = "latest", voice } = {}) {
    await this.next("connection.ready");
    await this.ask(
      "connection.resume",
      { subscriptions, notices, voice },
      "connection.resumed",
    );
    return this;
  }

  async status() {
    const [request, response] = await once(this.ws, "unexpected-response");
    response.resume();
    request.destroy();
    return response.statusCode;
  }
}
