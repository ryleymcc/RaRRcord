import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { installUploads } from "../deploy/vps/uploads.ts";
import { cappedProxy } from "./upload-proxy.mjs";

const origin = "https://rarrcord-benchmark.test";
const MiB = 1024 ** 2;
const self = fileURLToPath(import.meta.url);
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}
const diskWrites = async () => {
  const io = await readFile("/proc/self/io", "utf8").catch(() => null);
  return io ? Number(/^write_bytes:\s+(\d+)/m.exec(io)?.[1] ?? 0) : null;
};
const respond = (response, data) =>
  response
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify(data));

if (process.argv[2] === "--server") {
  const { chunkMiB, concurrency, latencyMs, dropEvery } = JSON.parse(
    process.argv[3],
  );
  const root = await mkdtemp(join(tmpdir(), "rarrcord-benchmark-"));
  const worker = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    respond(
      response,
      body.action === "stage"
        ? { attachment: body.key }
        : { id: request.headers.cookie },
    );
  });
  const uploads = installUploads(
    root,
    await listen(worker),
    origin,
    "benchmark",
  );
  const gateway = await listen(
    createServer((request, response) => {
      if (request.url === "/probe") return respond(response, { ok: true });
      void uploads.request(request, response, request.url.slice(1));
    }),
  );
  await fetch(gateway + "/admin", {
    method: "POST",
    headers: { origin, cookie: "admin" },
    body: JSON.stringify({
      minFree: 0,
      chunkSize: chunkMiB * MiB,
      concurrency,
    }),
  }).then((response) => response.arrayBuffer());
  let attempts = 0;
  const proxy = await listen(
    cappedProxy(gateway, {
      latencyMs,
      drop: (request) =>
        dropEvery > 0 &&
        request.method === "PUT" &&
        ++attempts % dropEvery === 0,
    }),
  );
  const baseline = process.memoryUsage.rss();
  const firstWrite = await diskWrites();
  let peak = baseline;
  const started = performance.now(),
    cpu = process.cpuUsage();
  const sample = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 15);
  process.send({ proxy });
  process.once("disconnect", () => {
    uploads.close();
    void rm(root, { recursive: true, force: true, maxRetries: 5 }).finally(() =>
      process.exit(1),
    );
  });
  process.once("message", async (keys) => {
    clearInterval(sample);
    peak = Math.max(peak, process.memoryUsage.rss());
    const elapsed = performance.now() - started;
    const usage = process.cpuUsage(cpu);
    const bytes = (
      await Promise.all(
        keys.map((key) => stat(join(root, "uploads-v1", key + ".file"))),
      )
    ).reduce((sum, file) => sum + file.size, 0);
    const lastWrite = await diskWrites();
    const writeAmplification =
      firstWrite === null || lastWrite === null
        ? null
        : (lastWrite - firstWrite) / bytes;
    uploads.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    process.send(
      {
        peakRssMiB: peak / MiB,
        rssGrowthMiB: (peak - baseline) / MiB,
        cpuPercent: (usage.user + usage.system) / elapsed / 10,
        logicalDiskMiB: bytes / MiB,
        writeAmplification,
      },
      () => process.exit(0),
    );
  });
} else {
  const fileMiB = Number(process.env.RARRCORD_BENCHMARK_MIB ?? 256);
  const matrix = [4, 8, 16, 32].flatMap((chunkMiB) =>
    [1, 2, 4, 8].map((concurrency) => ({
      chunkMiB,
      concurrency,
      users: 1,
      latencyMs: 0,
      dropEvery: 0,
    })),
  );
  matrix.push(
    ...[4, 8, 16, 32].map((chunkMiB) => ({
      chunkMiB,
      concurrency: 4,
      users: 2,
      latencyMs: 40,
      dropEvery: 13,
    })),
  );
  for (const scenario of matrix) {
    const child = fork(self, ["--server", JSON.stringify(scenario)], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    try {
      const [ready] = await once(child, "message");
      const base = ready.proxy;
      const send = (path, method, body, user, headers = {}) =>
        fetch(base + "/" + path, {
          method,
          body,
          headers: { origin, cookie: user, ...headers },
        });
      const probe = async () => {
        const start = performance.now();
        await send("probe", "GET", undefined, "tester").then((response) =>
          response.arrayBuffer(),
        );
        return performance.now() - start;
      };
      const idle = await Promise.all(Array.from({ length: 8 }, probe));
      let finished = false,
        retries = 0;
      const probes = [];
      const polling = (async () => {
        while (!finished) {
          probes.push(await probe());
          await delay(20);
        }
      })();
      const started = performance.now();
      let keys;
      try {
        keys = await Promise.all(
          Array.from({ length: scenario.users }, async (_, user) => {
            const key = "da770001" + randomBytes(28).toString("hex");
            const size = fileMiB * MiB;
            let init;
            for (let retry = 0; ; retry++) {
              init = await send(
                "init",
                "POST",
                JSON.stringify({
                  id: key,
                  name: "benchmark.bin",
                  channel: "general",
                  size,
                }),
                "u" + user,
              );
              if (init.status !== 429 || retry >= 5) break;
              await init.body.cancel();
              await delay(100 * 2 ** retry);
            }
            if (init.status !== 201) throw new Error(await init.text());
            const { chunkSize } = await init.json();
            const count = Math.ceil(size / chunkSize);
            let index = 0;
            await Promise.all(
              Array.from(
                { length: Math.min(count, scenario.concurrency) },
                async () => {
                  while (index < count) {
                    const current = index++;
                    const buffer = Buffer.alloc(
                      Math.min(chunkSize, size - current * chunkSize),
                      current % 251,
                    );
                    const headers = {
                      "content-type": "application/octet-stream",
                      "x-chunk-sha256": sha(buffer),
                    };
                    for (let retry = 0; ; retry++) {
                      const response = await send(
                        key + "/chunks/" + current,
                        "PUT",
                        buffer,
                        "u" + user,
                        headers,
                      ).catch(() => null);
                      const status = response?.status;
                      await response?.body?.cancel();
                      if (status === 200) break;
                      if ((status && status !== 429) || retry >= 5)
                        throw new Error("Chunk failed: " + status);
                      retries++;
                      await delay(100 * 2 ** retry);
                    }
                  }
                },
              ),
            );
            for (;;) {
              const response = await send(
                key + "/complete",
                "POST",
                "{}",
                "u" + user,
              );
              const status = response.status;
              await response.body.cancel();
              if (status === 200) break;
              if (status !== 202 && status !== 429)
                throw new Error("Finalize failed: " + status);
              await delay(40);
            }
            return key;
          }),
        );
      } finally {
        finished = true;
        await polling;
      }
      const seconds = (performance.now() - started) / 1000;
      child.send(keys);
      const [metrics] = await once(child, "message");
      const p95 = (values) =>
        values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
      console.log(
        JSON.stringify({
          ...scenario,
          fileMiB,
          seconds,
          MBps: (fileMiB * MiB * scenario.users) / 1e6 / seconds,
          idleProbeP95Ms: p95(idle),
          uploadProbeP95Ms: p95(probes),
          retries,
          ...metrics,
        }),
      );
    } finally {
      if (child.exitCode === null && child.connected) child.disconnect();
    }
  }
}
