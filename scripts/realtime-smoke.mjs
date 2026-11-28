import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { SUBPROTOCOL, VERSION } from "../lib/realtime-protocol.ts";

const base = process.env.RARRCORD_SMOKE_BASE ?? "http://127.0.0.1:18080";
const publicOrigin = process.env.RARRCORD_SMOKE_ORIGIN ?? base;
const release = process.env.RARRCORD_EXPECTED_RELEASE;
const expectedCommit = process.env.RARRCORD_EXPECTED_COMMIT;
const testOwnerCode = process.env.RARRCORD_SMOKE_OWNER_CODE;
let cookie = process.env.RARRCORD_SMOKE_COOKIE ?? "";
const local = new URL(base).hostname === "127.0.0.1";
const args = { redirect: "manual" };

async function health() {
  for (let attempt = 0; attempt < 45; attempt++) {
    const response = await fetch(base + "/healthz", {
      ...args,
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined);
    if (
      response?.ok &&
      (!release || response.headers.get("x-rarrcord-release") === release)
    ) {
      assert.equal((await response.json()).ok, true);
      if (expectedCommit && response.headers.has("x-rarrcord-commit")) {
        assert.equal(response.headers.get("x-rarrcord-commit"), expectedCommit);
      }
      return;
    }
    await response?.body?.cancel();
    await delay(2_000);
  }
  throw new Error(
    "HTTP health or expected source fingerprint could not be verified",
  );
}

await health();
if (testOwnerCode) {
  assert.ok(local, "Fixture registration is allowed only on loopback");
  const login = await fetch(base + "/signin-with-chatgpt", {
    ...args,
    method: "POST",
    headers: { origin: publicOrigin },
    body: new URLSearchParams({
      username: "admin",
      password: "isolated local container password",
      action: "register",
      code: testOwnerCode,
    }),
  });
  assert.equal(login.status, 303);
  cookie = login.headers.getSetCookie()[0].split(";")[0];
  const session = await fetch(base + "/api/ra/enroll", {
    ...args,
    method: "POST",
    headers: {
      origin: publicOrigin,
      cookie,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(session.status, 200);
  assert.equal((await session.json()).active, true);
  cookie += "; " + session.headers.getSetCookie()[0].split(";")[0];
}

const endpoint = base.replace(/^http/, "ws") + "/ws";
const ws = new WebSocket(endpoint, SUBPROTOCOL, {
  origin: publicOrigin,
  headers: cookie ? { cookie } : {},
  handshakeTimeout: 8_000,
});
const timeout = setTimeout(() => ws.terminate(), 10_000).unref();
try {
  if (!cookie) {
    const [request, response] = await once(ws, "unexpected-response");
    response.resume();
    assert.equal(response.statusCode, 401);
    ws.on("error", () => {});
    request.destroy();
    console.log(
      "HTTP health, release fingerprint and unauthenticated upgrade rejection verified.",
    );
    console.log(
      "Authenticated production handshake requires the restricted RARRCORD_SMOKE_COOKIE secret.",
    );
  } else {
    const [data] = await once(ws, "message");
    const ready = JSON.parse(String(data));
    assert.equal(ready.version, VERSION);
    assert.equal(ready.type, "connection.ready");
    assert.equal(ws.protocol, SUBPROTOCOL);
    const requestId = crypto.randomUUID();
    ws.send(
      JSON.stringify({
        version: VERSION,
        type: "connection.ping",
        requestId,
        payload: {},
      }),
    );
    const [reply] = await once(ws, "message");
    const pong = JSON.parse(String(reply));
    assert.equal(pong.type, "connection.pong");
    assert.equal(pong.requestId, requestId);
    console.log(
      "HTTP health, release fingerprint and authenticated WebSocket handshake verified.",
    );
    ws.close();
  }
} finally {
  clearTimeout(timeout);
  ws.terminate();
}
