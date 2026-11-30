import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createFixture } from "./realtime-fixture.mjs";
import { SocketClient } from "./realtime-socket.mjs";
import { MAX_FRAME_BYTES } from "../lib/realtime-protocol.ts";

test(
  "production gateway, Worker, SQLite and R2",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await createFixture({
      users: ["admin", "alice", "bob", "carol"],
    });
    t.after(() => fixture.close());
    const sockets = new Set();
    t.after(() => {
      for (const socket of sockets) socket.close();
    });
    const client = (user, options) => {
      const socket = new SocketClient(
        fixture.base,
        fixture.cookieJar.get(user),
        options,
      );
      sockets.add(socket);
      return socket;
    };
    let alice, bob, carol;
    let last = 0;
    const general = { channel: "general" };
    const send = (socket, text, extra = {}) =>
      socket.ask(
        "message.create",
        { ...general, clientMessageId: crypto.randomUUID(), text, ...extra },
        "message.ack",
      );

    await t.test(
      "rejects missing credentials, forged identity, wrong origin and wrong version",
      async () => {
        assert.equal(await client("anonymous").status(), 401);
        assert.equal(
          await client("alice", {
            origin: "https://elsewhere.invalid",
          }).status(),
          403,
        );
        assert.equal(
          await client("alice", { protocol: "rarrcord.v99" }).status(),
          426,
        );
        assert.equal(
          (await fixture.http("/api/ra/realtime?rooms=1")).status,
          404,
        );
        const expired = fixture.cookieJar.get("carol");
        fixture.dbRun((db) =>
          db
            .prepare("UPDATE sessions SET expires=0 WHERE uid='local:carol'")
            .run(),
        );
        assert.equal(await client("carol").status(), 401);
        fixture.dbRun((db) =>
          db
            .prepare("UPDATE sessions SET expires=? WHERE uid='local:carol'")
            .run(Date.now() + 60_000),
        );
        assert.equal(fixture.cookieJar.get("carol"), expired);
      },
    );

    await t.test(
      "commits before acknowledgement, broadcasts in order and enforces ownership",
      async () => {
        [alice, bob, carol] = await Promise.all(
          ["alice", "bob", "carol"].map(async (user) =>
            client(user).connect({
              subscriptions: [{ ...general, cursor: 0 }],
            }),
          ),
        );
        const [first, second] = await Promise.all([
          send(alice, "first"),
          send(bob, "second"),
        ]);
        const rows = fixture.dbRun((db) =>
          db.prepare("SELECT id,body,uid FROM messages ORDER BY id").all(),
        );
        assert.deepEqual(
          new Set(rows.map((row) => row.id)),
          new Set([first.payload.id, second.payload.id]),
        );
        const received = await Promise.all(
          rows.map((row) =>
            bob.next(
              "message.created",
              (event) => event.payload.message.id === row.id,
            ),
          ),
        );
        assert.deepEqual(
          received.map((event) => event.payload.message.id),
          rows.map((row) => row.id),
        );
        assert.ok(received[1].payload.cursor > received[0].payload.cursor);
        const id = first.payload.id;
        assert.equal(
          (
            await bob.ask(
              "message.update",
              { ...general, id, text: "forged" },
              "error",
            )
          ).payload.code,
          403,
        );
        assert.equal(
          (await bob.ask("message.delete", { ...general, id }, "error")).payload
            .code,
          403,
        );
        await alice.ask("message.update", { ...general, id, text: "edited" });
        await bob.next(
          "message.updated",
          (event) => event.payload.message.body === "edited",
        );
        await bob.ask("reaction.add", { ...general, id, emoji: "👍" });
        await alice.next(
          "reaction.updated",
          (event) => JSON.parse(event.payload.message.reactions)["👍"] === 1,
        );
        await bob.ask("reaction.remove", { ...general, id, emoji: "👍" });
        await alice.next(
          "reaction.updated",
          (event) =>
            event.payload.message.id === id &&
            event.payload.message.reactions === "{}",
        );
        await alice.ask("message.delete", { ...general, id });
        last = (
          await bob.next(
            "message.deleted",
            (event) => event.payload.message.id === id,
          )
        ).payload.cursor;
      },
    );

    await t.test(
      "recovers missed edits and lost acknowledgements across a process restart",
      async () => {
        const edit = await send(bob, "edit before outage");
        const remove = await send(alice, "delete before outage");
        const editCursor = await bob.next(
          "message.created",
          (event) => event.payload.message.id === edit.payload.id,
        );
        const removeCursor = await bob.next(
          "message.created",
          (event) => event.payload.message.id === remove.payload.id,
        );
        last = Math.max(editCursor.payload.cursor, removeCursor.payload.cursor);
        bob.close();
        assert.equal(
          (
            await fixture.as("bob", "message", {
              action: "edit",
              ...general,
              id: edit.payload.id,
              text: "edited while away",
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await fixture.as("alice", "message", {
              action: "delete",
              ...general,
              id: remove.payload.id,
            })
          ).status,
          200,
        );
        const clientMessageId = crypto.randomUUID();
        const closed = once(alice.ws, "close");
        // Pause incoming frames before sending. Carol observes the commit while Alice cannot receive its ack.
        alice.ws.pause();
        alice.emit("message.create", {
          ...general,
          clientMessageId,
          text: "committed during disconnect",
        });
        const committed = await carol.next(
          "message.created",
          (event) =>
            event.payload.message.client_message_id === clientMessageId,
        );
        alice.close();
        await closed;
        await fixture.stop();
        await fixture.start();
        [alice, bob] = await Promise.all([
          client("alice").connect({
            subscriptions: [{ ...general, cursor: last }],
          }),
          client("bob").connect({
            subscriptions: [{ ...general, cursor: last }],
          }),
        ]);
        const first = await send(alice, "committed during disconnect", {
          clientMessageId,
        });
        const original = await bob.next(
          "message.created",
          (event) => event.payload.message.id === first.payload.id,
        );
        const retry = await send(alice, "committed during disconnect", {
          clientMessageId,
        });
        assert.equal(retry.payload.id, first.payload.id);
        assert.equal(
          fixture.dbRun((db) =>
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM messages WHERE client_message_id=?",
              )
              .get(clientMessageId),
          ).count,
          1,
        );
        assert.equal(
          fixture.dbRun((db) =>
            db
              .prepare("SELECT COUNT(*) AS count FROM events WHERE mid=?")
              .get(first.payload.id),
          ).count,
          1,
        );
        assert.equal(first.payload.id, committed.payload.message.id);
        await bob.next(
          "message.updated",
          (event) => event.payload.message.body === "edited while away",
        );
        await bob.next(
          "message.deleted",
          (event) => event.payload.message.id === remove.payload.id,
        );
        assert.ok(original.payload.cursor > last);
        assert.equal(
          (
            await bob.ask(
              "channel.subscribe",
              { ...general, cursor: Number.MAX_SAFE_INTEGER },
              "connection.resync_required",
            )
          ).payload.channel,
          "general",
        );
        const snapshot = await fixture.as("bob", "history?channel=general");
        await bob.ask(
          "channel.subscribe",
          { ...general, cursor: snapshot.json.cursor },
          "channel.subscribed",
        );
        carol = await client("carol").connect();
      },
    );

    await t.test(
      "preserves inbox privacy and per-account read markers during live delivery",
      async () => {
        const result = await fixture.as("alice", "dm", {
          users: ["local:bob"],
        });
        const channel = result.json.id;
        assert.equal(result.status, 200);
        await Promise.all(
          [alice, bob].map((socket) =>
            socket.next("inbox.updated", (event) =>
              event.payload.directMessages.some((dm) => dm.id === channel),
            ),
          ),
        );
        await bob.ask(
          "channel.subscribe",
          { channel, cursor: 0 },
          "channel.subscribed",
        );
        assert.equal(
          (
            await carol.ask(
              "channel.subscribe",
              { channel, cursor: 0 },
              "error",
            )
          ).payload.code,
          404,
        );
        const ack = await send(alice, "private direct message", { channel });
        await bob.next(
          "message.created",
          (event) =>
            event.payload.channel === channel &&
            event.payload.message.id === ack.payload.id,
        );
        const inbox = (event) =>
          event.payload.directMessages.find((dm) => dm.id === channel);
        await bob.next("inbox.updated", (event) => inbox(event)?.unread === 1);
        await bob.ask("message.read", { channel, id: ack.payload.id });
        await bob.next(
          "inbox.updated",
          (event) =>
            inbox(event)?.unread === 0 &&
            inbox(event)?.readThrough === ack.payload.id,
        );
        await carol.ask("connection.ping", {}, "connection.pong");
        assert.equal(
          carol.frames.some(
            (event) =>
              (event.type === "message.created" &&
                event.payload.channel === channel) ||
              inboxIfPresent(event, channel),
          ),
          false,
        );
      },
    );

    await t.test(
      "separates servers and keeps cross-server mentions private",
      async () => {
        const workspace = await fixture.as("admin", "admin", {
          action: "server",
          name: "Separate server",
        });
        assert.equal(workspace.status, 200);
        const outside = await fixture.as("admin", "admin", {
          action: "channel",
          server: workspace.json.id,
          name: "Other channel",
          kind: "text",
        });
        assert.equal(outside.status, 200);
        const channel = outside.json.id;
        assert.equal(
          (
            await alice.ask(
              "channel.subscribe",
              { channel, cursor: 0 },
              "error",
            )
          ).payload.code,
          404,
        );
        const admin = await client("admin").connect({
          subscriptions: [{ channel, cursor: 0 }],
        });
        const posted = await fixture.as("admin", "message", {
          channel,
          text: "Notice for @everyone",
        });
        assert.equal(posted.status, 200);
        await admin.next(
          "message.created",
          (event) => event.payload.message.id === posted.json.id,
        );
        await alice.ask("connection.ping", {}, "connection.pong");
        assert.equal(
          alice.frames.some(
            (event) =>
              (event.type === "message.created" &&
                event.payload.channel === channel) ||
              (event.type === "notifications.updated" &&
                event.payload.notices.some(
                  (notice) => notice.channel === channel,
                )),
          ),
          false,
        );
        admin.close();
      },
    );

    await t.test(
      "validates staged attachment ownership and keeps binary transfers on HTTP",
      async () => {
        const id =
          "da770001" + crypto.randomUUID().replaceAll("-", "") + "a".repeat(24);
        const started = await fixture.as("alice", "upload/init", {
          id,
          channel: "general",
          name: "note.txt",
          size: 14,
        });
        assert.equal(started.status, 201, started.body.toString());
        const body = Buffer.from("fixture sample");
        const checksum = createHash("sha256").update(body).digest("hex");
        const put = await fixture.http("/api/ra/upload/" + id + "/chunks/0", {
          cookies: fixture.cookieJar.get("alice"),
          method: "PUT",
          input: body,
          headers: {
            "content-type": "application/octet-stream",
            "x-chunk-sha256": checksum,
          },
        });
        assert.equal(put.status, 200, put.body.toString());
        assert.equal(
          (await fixture.as("bob", "upload/" + id + "/status")).status,
          404,
        );
        assert.equal(
          (await fixture.as("alice", "upload-internal", { action: "stage" }))
            .status,
          404,
        );
        let upload;
        for (let attempt = 0; attempt < 30; attempt++) {
          upload = await fixture.as("alice", "upload/" + id + "/complete", {});
          if (upload.status !== 202) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(upload.status, 200, upload.body.toString());
        const { attachment } = upload.json;
        const replay = await fixture.as(
          "alice",
          "upload/" + id + "/complete",
          {},
        );
        assert.deepEqual(replay.json, { attachment });
        assert.match(attachment, /^[a-f0-9]{64}$/);
        assert.equal(
          (await fixture.as("alice", "attachment?key=" + attachment)).status,
          404,
        );
        const reference = {
          ...general,
          attachment,
          clientMessageId: crypto.randomUUID(),
          text: "",
        };
        assert.equal(
          (await bob.ask("message.create", reference, "error")).payload.code,
          404,
        );
        const ack = await alice.ask("message.create", reference, "message.ack");
        const frame = await bob.next(
          "message.created",
          (event) => event.payload.message.id === ack.payload.id,
        );
        assert.equal(frame.payload.message.filename, "note.txt");
        const downloaded = await fixture.as(
          "bob",
          "attachment?key=" + attachment + "&download=1",
        );
        assert.equal(downloaded.status, 200);
        assert.equal(downloaded.body.toString(), "fixture sample");
        const ranged = await fixture.http(
          "/api/ra/attachment?key=" + attachment,
          {
            cookies: fixture.cookieJar.get("bob"),
            headers: { range: "bytes=8-13" },
          },
        );
        assert.equal(ranged.status, 206);
        assert.equal(ranged.body.toString(), "sample");
      },
    );

    await t.test(
      "scopes typing and voice, keeps presence with a second device and expires typing",
      async () => {
        const another = await client("alice").connect({
          subscriptions: [{ ...general, cursor: 0 }],
        });
        const begin = bob.frames.length;
        await alice.ask("typing.start", general);
        await bob.next(
          "typing.updated",
          (event) => event.payload.names.includes("alice"),
          begin,
        );
        assert.equal(
          carol.frames.some(
            (event) =>
              event.type === "typing.updated" &&
              event.payload.names.includes("alice"),
          ),
          false,
        );
        await bob.next(
          "typing.updated",
          (event) => !event.payload.names.length,
          bob.frames.length,
        );
        another.close();
        await bob.ask("connection.ping", {}, "connection.pong");
        assert.ok(
          bob.frames
            .filter((event) => event.type === "presence.updated")
            .at(-1)
            .payload.people.some(
              (person) =>
                person.id === "local:alice" && person.status === "online",
            ),
        );
        const channel = "gaming",
          peer = crypto.randomUUID(),
          target = crypto.randomUUID();
        assert.equal(
          (
            await carol.ask(
              "rtc.offer",
              { channel, peer, target, value: { type: "offer", sdp: "v=0" } },
              "error",
            )
          ).payload.code,
          403,
        );
        await Promise.all([
          alice.ask("voice.join", { channel, peer }),
          bob.ask("voice.join", { channel, peer: target }),
        ]);
        await bob.next(
          "voice.state",
          (event) => event.payload.voice?.length === 2,
        );
        await alice.ask("rtc.offer", {
          channel,
          peer,
          target,
          value: { type: "offer", sdp: "v=0" },
        });
        const offer = await bob.next("voice.state", (event) =>
          event.payload.signals?.some((signal) => signal.sender === peer),
        );
        assert.equal(
          JSON.parse(offer.payload.signals[0].data).value.type,
          "offer",
        );
        const cursor = offer.payload.signalCursor;
        const closed = once(bob.ws, "close");
        bob.close();
        await closed;
        bob = await client("bob").connect({
          voice: { channel, peer: target, cursor },
        });
        await bob.next(
          "voice.state",
          (event) => event.payload.voice?.length === 2,
        );
        await bob.ask("rtc.answer", {
          channel,
          peer: target,
          target: peer,
          value: { type: "answer", sdp: "v=0" },
        });
        await alice.next("voice.state", (event) =>
          event.payload.signals?.some(
            (signal) => JSON.parse(signal.data).value?.type === "answer",
          ),
        );
        await alice.ask("rtc.ice_candidate", {
          channel,
          peer,
          target,
          values: [{ candidate: "candidate:fixture" }],
        });
        await bob.next("voice.state", (event) =>
          event.payload.signals?.some(
            (signal) => JSON.parse(signal.data).type === "candidates",
          ),
        );
        await bob.ask("voice.leave", { channel, peer: target });
        await alice.next(
          "voice.state",
          (event) => event.payload.voice?.length === 1,
          alice.frames.length,
        );
      },
    );

    await t.test(
      "revocation removes subscriptions before later delivery and denies timeout/banned writers",
      async () => {
        const created = await fixture.as("admin", "admin", {
          action: "channel",
          server: "community",
          name: "Team",
          kind: "private",
          users: ["local:alice", "local:bob"],
        });
        const channel = created.json.id;
        await bob.ask(
          "channel.subscribe",
          { channel, cursor: 0 },
          "channel.subscribed",
        );
        await fixture.as("admin", "admin", {
          action: "channel",
          target: channel,
          server: "community",
          name: "Team",
          kind: "private",
          users: ["local:alice"],
        });
        await bob.next(
          "connection.resync_required",
          (event) => event.payload.channel === channel,
        );
        await send(alice, "restricted after revocation", { channel });
        await bob.ask("connection.ping", {}, "connection.pong");
        assert.equal(
          bob.frames.some(
            (event) =>
              event.type === "message.created" &&
              event.payload.channel === channel,
          ),
          false,
        );
        await fixture.as("admin", "moderate", {
          action: "timeout",
          target: "local:bob",
          server: "community",
          duration: 60000,
        });
        assert.equal(
          (
            await bob.ask(
              "message.create",
              {
                ...general,
                clientMessageId: crypto.randomUUID(),
                text: "timed out",
              },
              "error",
            )
          ).payload.code,
          403,
        );
        const revoked = once(bob.ws, "close");
        await fixture.as("admin", "admin", {
          action: "account",
          target: "local:bob",
          state: "banned",
          role: "member",
        });
        assert.equal((await revoked)[0], 4401);
        assert.equal(await client("bob").status(), 401);
      },
    );

    await t.test(
      "bounds malformed, oversized and flooding clients",
      async () => {
        carol.ws.send("not json");
        await carol.next("error", (event) => event.payload.code === 400);
        const before = carol.frames.length;
        carol.emit("message.create", {
          ...general,
          clientMessageId: crypto.randomUUID(),
          text: "forged",
          uid: "local:admin",
        });
        await carol.next(
          "error",
          (event) => event.payload.code === 400,
          before,
        );
        const closed = once(carol.ws, "close");
        carol.ws.send("x".repeat(MAX_FRAME_BYTES + 1));
        assert.equal((await closed)[0], 1009);
        carol = await client("carol").connect();
        const flood = once(carol.ws, "close");
        for (let index = 0; index < 60; index++)
          carol.emit("connection.ping", {});
        assert.equal((await flood)[0], 4429);
        assert.equal(
          (await alice.ask("connection.ping", {}, "connection.pong")).payload
            .metrics.rateLimited > 0,
          true,
        );
      },
    );
  },
);

function inboxIfPresent(event, channel) {
  return (
    event.type === "inbox.updated" &&
    event.payload.directMessages.some((dm) => dm.id === channel)
  );
}

test(
  "downloads a legacy R2 attachment through the upgraded gateway",
  { timeout: 45000 },
  async (t) => {
    const fixture = await createFixture({ users: ["admin", "alice", "bob"] });
    t.after(() => fixture.close());
    const boundary = "rarrcord-legacy";
    const old = Buffer.from(
      "--" +
        boundary +
        '\r\nContent-Disposition: form-data; name="file"; filename="old.gif"\r\n' +
        "Content-Type: image/gif\r\n\r\nGIF89aold\r\n--" +
        boundary +
        "--\r\n",
    );
    const avatar = await fixture.http("/api/ra/avatar", {
      cookies: fixture.cookieJar.get("alice"),
      input: old,
      headers: {
        "content-type": "multipart/form-data; boundary=" + boundary,
      },
    });
    assert.equal(avatar.status, 200);
    const legacy = fixture.dbRun((db) => {
      const key = db
        .prepare("SELECT avatar FROM users WHERE id='local:alice'")
        .get().avatar;
      db.prepare(
        "INSERT INTO messages(channel,uid,body,attachment,filename,created) VALUES('general','local:alice','',?,'old.gif',?)",
      ).run(key, Date.now());
      return key;
    });
    const oldDownload = await fixture.as(
      "bob",
      "attachment?key=" + legacy + "&download=1",
    );
    assert.equal(oldDownload.status, 200);
    assert.equal(oldDownload.body.toString(), "GIF89aold");
  },
);

test(
  "heartbeat evicts an unresponsive client without affecting another connection",
  { timeout: 45_000 },
  async () => {
    const fixture = await createFixture({
      users: ["alice", "bob"],
      heartbeatMs: 1500,
    });
    const alice = new SocketClient(
      fixture.base,
      fixture.cookieJar.get("alice"),
      { autoPong: false },
    );
    const bob = new SocketClient(fixture.base, fixture.cookieJar.get("bob"));
    try {
      const connectedAt = Date.now();
      fixture.dbRun((db) =>
        db.prepare("UPDATE users SET seen=0 WHERE id='local:alice'").run(),
      );
      await Promise.all([alice.connect(), bob.connect()]);
      const death = once(alice.ws, "close");
      assert.equal((await death)[0], 1006);
      const metrics = await bob.ask("connection.ping", {}, "connection.pong");
      assert.equal(metrics.payload.metrics.connections, 1);
      assert.equal(metrics.payload.metrics.heartbeatFailures, 1);
      const presence = await bob.next(
        "presence.updated",
        (event) =>
          event.payload.people.some(
            (person) =>
              person.id === "local:alice" && person.status === "offline",
          ),
        1,
      );
      const { lastOnline } = presence.payload.people.find(
        (person) => person.id === "local:alice",
      );
      assert.ok(lastOnline >= connectedAt && lastOnline <= Date.now());
    } finally {
      alice.close();
      bob.close();
      await fixture.close();
    }
  },
);

test(
  "shares each visible person's heartbeat round trip as latency",
  { timeout: 30_000 },
  async () => {
    const fixture = await createFixture({
      users: ["alice", "bob"],
      heartbeatMs: 1000,
    });
    const alice = new SocketClient(
      fixture.base,
      fixture.cookieJar.get("alice"),
    );
    const bob = new SocketClient(fixture.base, fixture.cookieJar.get("bob"));
    try {
      await Promise.all([alice.connect(), bob.connect()]);
      const event = await bob.next("latency.updated", (event) =>
        ["local:alice", "local:bob"].every((id) =>
          event.payload.people.some((person) => person.id === id),
        ),
      );
      for (const person of event.payload.people) {
        assert.ok(Number.isInteger(person.ms) && person.ms >= 0, person);
      }
    } finally {
      alice.close();
      bob.close();
      await fixture.close();
    }
  },
);
