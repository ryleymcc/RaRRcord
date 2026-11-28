import { mkdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { createFixture } from "../tests/realtime-fixture.mjs";
import { SocketClient } from "../tests/realtime-socket.mjs";

const options = Object.fromEntries(
  process.argv
    .slice(2)
    .map((argument) => argument.replace(/^--/, "").split("=")),
);
const clients = Number(options.clients ?? 10);
const rounds = Number(options.rounds ?? 4);
const interval = Number(options.interval ?? 300);
const mode = options.mode ?? "both";
const workload = options.workload ?? "chat";
const idle = Number(options.idle ?? (workload === "idle" ? 15_000 : 0));
if (
  !Number.isInteger(clients) ||
  clients < 2 ||
  clients > 1000 ||
  !Number.isInteger(rounds) ||
  rounds < 1 ||
  rounds > 250 ||
  !["both", "legacy", "websocket"].includes(mode) ||
  ![
    "chat",
    "fanout",
    "reconnect",
    "idle",
    "typing",
    "slow",
    "rtc",
    "sustained",
  ].includes(workload) ||
  !Number.isFinite(interval) ||
  interval < 0 ||
  !Number.isFinite(idle) ||
  idle < 0
) {
  throw new Error("Invalid benchmark options");
}
const users = Array.from(
  { length: clients },
  (_, index) => "load_" + String(index).padStart(4, "0"),
);
const channelFor = (index) =>
  workload === "fanout" || index % 2 === 0 ? "general" : "random";
const deadline = Number(options.deadline ?? 20_000);
const latencyLimit = Number(options.p95 ?? 10_000);
if (
  !Number.isFinite(deadline) ||
  deadline <= 0 ||
  !Number.isFinite(latencyLimit) ||
  latencyLimit <= 0
)
  throw new Error("Invalid deadline or P95 threshold");
const metrics = [];
const sockets = [];
const timings = { delivery: [], acknowledgement: [] };
let duplicates = 0;
let unexpected = 0;
let expected = 0;
let connectionSuccess = 0;
let writes = 0;
let httpPolls = 0;

function summary(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const percentile = (fraction) =>
    Math.round(
      (sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0) * 100,
    ) / 100;
  return {
    median: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: percentile(1),
  };
}

async function run(legacy) {
  Object.values(timings).forEach((array) => {
    array.length = 0;
  });
  sockets.length = 0;
  metrics.length = 0;
  duplicates =
    unexpected =
    expected =
    connectionSuccess =
    writes =
    httpPolls =
      0;
  const fixture = await createFixture({ users, legacy });
  const seen = users.map(() => new Map());
  const cursors = users.map(() => 0);
  const beginning = performance.now();
  let polling = true;
  const readers = [];
  let open;
  try {
    if (legacy) {
      users.forEach((user, index) => {
        readers.push(
          (async () => {
            while (polling) {
              const result = await fixture.as(
                user,
                "poll?channel=" +
                  channelFor(index) +
                  "&after=" +
                  cursors[index],
              );
              httpPolls++;
              if (result.status === 200) {
                cursors[index] = result.json.cursor;
                for (const message of result.json.messages) {
                  if (seen[index].has(message.id)) duplicates++;
                  else seen[index].set(message.id, performance.now());
                }
              }
              if (polling) await delay(1_500);
            }
          })(),
        );
      });
    } else {
      open = async (user, index, record = true) => {
        const client = new SocketClient(
          fixture.base,
          fixture.cookieJar.get(user),
        );
        sockets[index] = client;
        client.ws.on("message", (raw) => {
          const event = JSON.parse(String(raw));
          if (event.type === "message.created") {
            if (event.payload.channel !== channelFor(index)) {
              unexpected++;
              return;
            }
            cursors[index] = event.payload.cursor;
            if (seen[index].has(event.payload.message.id)) duplicates++;
            else seen[index].set(event.payload.message.id, performance.now());
          }
        });
        await client.connect({
          subscriptions: [
            { channel: channelFor(index), cursor: cursors[index] },
          ],
        });
        if (record) connectionSuccess++;
      };
      for (let index = 0; index < users.length; index += 16) {
        await Promise.all(
          users
            .slice(index, index + 16)
            .map((user, offset) => open(user, index + offset)),
        );
      }
      if (workload === "reconnect") {
        sockets.forEach((client) => client.close());
        for (let index = 0; index < users.length; index += 16) {
          await Promise.all(
            users
              .slice(index, index + 16)
              .map((user, offset) => open(user, index + offset)),
          );
        }
      }
      if (workload === "typing") {
        for (let index = 0; index < users.length; index += 16) {
          await Promise.all(
            sockets.slice(index, index + 16).map((socket, offset) =>
              socket.ask("typing.start", {
                channel: channelFor(index + offset),
              }),
            ),
          );
        }
      }
      if (workload === "rtc") {
        const first = sockets[0],
          second = sockets[1];
        const channel = "gaming",
          peer = crypto.randomUUID(),
          target = crypto.randomUUID();
        await first.ask("voice.join", { channel, peer });
        await second.ask("voice.join", { channel, peer: target });
        for (let index = 0; index < Math.min(rounds, 30); index++) {
          await first.ask("rtc.ice_candidate", {
            channel,
            peer,
            target,
            values: [{ candidate: "candidate:load-fixture-" + index }],
          });
        }
        await second.next("voice.state", (event) =>
          event.payload.signals?.some((signal) =>
            signal.data.includes(
              "candidate:load-fixture-" + (Math.min(rounds, 30) - 1),
            ),
          ),
        );
      }
      if (workload === "slow") sockets.at(-1).ws.pause();
    }
    if (idle) await delay(idle);
    const plan =
      workload === "idle"
        ? []
        : Array.from({ length: rounds }, (_, index) => index);
    const delivered = [];
    const send = async (sequence) => {
      const index =
        sequence % (workload === "slow" && !legacy ? clients - 1 : clients);
      const channel = channelFor(index);
      const text =
        "Benchmark message " +
        sequence +
        (workload === "slow" ? " " + "x".repeat(7600) : "");
      const start = performance.now();
      const response = legacy
        ? (await fixture.as(users[index], "message", { channel, text })).json
        : (
            await sockets[index].ask(
              "message.create",
              { channel, text, clientMessageId: crypto.randomUUID() },
              "message.ack",
            )
          ).payload;
      if (!response?.id)
        throw new Error("Benchmark write did not receive an acknowledgement");
      timings.acknowledgement.push(performance.now() - start);
      writes++;
      delivered.push({ channel, id: response.id, start });
    };
    for (let index = 0; index < plan.length; index += 4) {
      await Promise.all(plan.slice(index, index + 4).map(send));
      if (interval) await delay(interval);
    }
    if (!legacy && workload === "slow") sockets.at(-1).ws.resume();
    const end = performance.now() + deadline;
    while (performance.now() < end) {
      if (!legacy && workload === "slow" && sockets.at(-1).ws.readyState >= 2) {
        await open(users.at(-1), users.length - 1, false);
      }
      const complete = delivered.every(({ channel, id }) =>
        seen.every(
          (messages, index) =>
            channelFor(index) !== channel || messages.has(id),
        ),
      );
      if (complete) break;
      await delay(25);
    }
    if (!legacy) {
      metrics.push(
        (await sockets[0].ask("connection.ping", {}, "connection.pong")).payload
          .metrics,
      );
    }
    for (const { channel, id, start } of delivered) {
      seen.forEach((messages, index) => {
        if (channel === channelFor(index)) {
          expected++;
          if (messages.has(id)) timings.delivery.push(messages.get(id) - start);
        } else if (messages.has(id)) unexpected++;
      });
    }
    const elapsed = (performance.now() - beginning) / 1000;
    const lost = expected - timings.delivery.length;
    const committed = fixture.dbRun((db) =>
      db.prepare("SELECT COUNT(*) AS count FROM messages").get(),
    ).count;
    return {
      transport: legacy ? "HTTP polling" : "WebSocket",
      workload,
      clients,
      rounds,
      elapsedSeconds: elapsed,
      acknowledgementMs: summary(timings.acknowledgement),
      deliveryMs: summary(timings.delivery),
      writes,
      committed,
      throughputPerSecond: writes / elapsed,
      delivered: timings.delivery.length,
      expected,
      lost,
      unexpected,
      duplicates,
      deliveryFailureRate: expected ? lost / expected : 0,
      httpPolls,
      connectionSuccessRate: legacy
        ? null
        : connectionSuccess / (clients * (workload === "reconnect" ? 2 : 1)),
      gatewayMetrics: metrics[0] ?? null,
    };
  } finally {
    polling = false;
    for (const socket of sockets) socket.close();
    await Promise.allSettled(readers);
    await fixture.close();
  }
}

const reports = [];
if (mode !== "websocket") reports.push(await run(true));
if (mode !== "legacy") reports.push(await run(false));
const directory = options.output ?? "work/benchmark";
await mkdir(directory, { recursive: true });
const data = {
  recordedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  reports,
};
await writeFile(
  directory + "/benchmark.json",
  JSON.stringify(data, null, 2) + "\n",
);
const rows = reports.map((result) =>
  [
    result.transport,
    result.clients,
    result.acknowledgementMs.p95,
    result.deliveryMs.median,
    result.deliveryMs.p95,
    result.deliveryMs.p99,
    result.deliveryMs.max,
    result.httpPolls,
    result.delivered + "/" + result.expected,
  ].join(" | "),
);
const markdown =
  "# RaRRcord " +
  workload +
  " benchmark\n\n" +
  "Each run uses a fresh loopback gateway, Worker, and SQLite database. Latencies are in milliseconds.\n\n" +
  "| Transport | Clients | Ack P95 | Delivery median | Delivery P95 | Delivery P99 | Delivery max | HTTP polls | Delivered |\n" +
  "|---|---:|---:|---:|---:|---:|---:|---:|---:|\n" +
  rows.map((row) => "| " + row + " |").join("\n") +
  "\n";
await writeFile(directory + "/benchmark.md", markdown);
console.log(markdown);
if (
  reports.some(
    (result) =>
      result.lost ||
      result.unexpected ||
      result.duplicates ||
      result.writes !== result.committed ||
      (result.connectionSuccessRate !== null &&
        result.connectionSuccessRate !== 1) ||
      result.deliveryMs.p95 > latencyLimit,
  )
)
  process.exitCode = 1;
