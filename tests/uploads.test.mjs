import { createHash, randomBytes } from "node:crypto";
import { createServer, request as rawRequest } from "node:http";
import {
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkLength, installUploads } from "../deploy/vps/uploads.ts";
import { cappedProxy, requestLimit } from "../scripts/upload-proxy.mjs";

const MiB = 1024 ** 2;
const origin = "https://rarrcord.test";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const key = () => "da770001" + randomBytes(28).toString("hex");
async function listening(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

async function harness(t) {
  const root = await mkdtemp(join(tmpdir(), "rarrcord-uploads-"));
  const staged = new Set();
  const worker = createServer(async (request, response) => {
    if (request.headers["x-rarrcord-upload-token"] !== "test-only") {
      response.writeHead(404).end();
      return;
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    const id = request.headers.cookie;
    const result = (status, data) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(data));
    if (body.action === "references")
      return result(
        200,
        body.keys.filter((key) => staged.has(key)),
      );
    if (!["alice", "bob", "admin"].includes(id))
      return result(401, { error: "Sign in." });
    if (body.owner && body.owner !== id)
      return result(404, { error: "Upload unavailable." });
    if (body.action === "admin" && id !== "admin")
      return result(403, { error: "Administrator required." });
    if (body.channel && body.channel !== "general")
      return result(404, { error: "Channel unavailable." });
    if (body.action === "stage") {
      staged.add(body.key);
      return result(200, { attachment: body.key });
    }
    if (body.action === "cancel") staged.delete(body.key);
    return result(200, { id });
  });
  const workerURL = await listening(worker);
  let uploads = installUploads(root, workerURL, origin, "test-only");
  const gateway = createServer((request, response) => {
    const path = request.url.slice(1);
    if (path.startsWith("download/")) {
      const id = path.split("/")[1];
      if (!staged.has(id) || request.headers.cookie !== "alice")
        return response.writeHead(404).end();
      return void uploads.download(request, response, id, {
        etag: '"' + id + '"',
      });
    }
    void uploads.request(request, response, path);
  });
  const proxy = cappedProxy(await listening(gateway));
  const base = await listening(proxy);
  t.after(async () => {
    uploads.close();
    for (const server of [proxy, gateway, worker]) {
      const done = once(server, "close");
      server.close();
      server.closeAllConnections();
      await done;
    }
    await rm(root, { recursive: true, force: true });
  });
  const request = (
    path,
    { method = "GET", user = "alice", body, headers } = {},
  ) =>
    fetch(base + "/" + path, {
      method,
      headers: { cookie: user, origin, connection: "close", ...headers },
      body,
    }).catch((error) => {
      throw new Error(method + " " + path + " failed", { cause: error });
    });
  const json = (path, data, user) =>
    request(path, {
      method: "POST",
      user,
      body: JSON.stringify(data),
      headers: { "content-type": "application/json" },
    });
  const init = (id, size, name = "test.bin") =>
    json("init", { id, name, size, channel: "general" });
  const put = (id, index, body, checksum = sha(body)) =>
    request(id + "/chunks/" + index, {
      method: "PUT",
      body,
      headers: {
        "content-type": "application/octet-stream",
        "x-chunk-sha256": checksum,
      },
    });
  const complete = async (id) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const response = await json(id + "/complete", {});
      if (![202, 429].includes(response.status)) return response;
      await response.body.cancel();
      await delay(40);
    }
    throw new Error("Verification did not finish.");
  };
  return {
    base,
    request,
    json,
    init,
    put,
    complete,
    staged,
    folder: join(root, "uploads-v1"),
    cleanup: () => uploads.cleanup(),
    restart() {
      uploads.close();
      uploads = installUploads(root, workerURL, origin, "test-only");
    },
  };
}

test("chunk lengths and positional offsets beyond 4 GiB", () => {
  const offset = 4 * 1024 ** 3;
  assert.equal(chunkLength(offset + 123, 16 * MiB, 256), 123);
  assert.equal(chunkLength(offset + 123, 16 * MiB, 255), 16 * MiB);
  for (const index of [-1, 257, 0.2, Number.MAX_SAFE_INTEGER])
    assert.throws(
      () => chunkLength(offset + 123, 16 * MiB, index),
      /Invalid chunk index/,
    );
  assert.throws(() => chunkLength(0, MiB, 0), /Invalid chunk index/);
});

test(
  "writes a sparse final chunk above the 4 GiB offset",
  { skip: process.platform !== "linux" },
  async (t) => {
    const h = await harness(t);
    const id = key(),
      offset = 4 * 1024 ** 3;
    const tail = Buffer.from("large offset");
    assert.equal((await h.json("admin", { minFree: 0 }, "admin")).status, 200);
    assert.equal((await h.init(id, offset + tail.length)).status, 201);
    assert.equal((await h.put(id, 256, tail)).status, 200);
    const handle = await open(join(h.folder, id + ".part"), "r");
    try {
      assert.equal((await handle.stat()).size, offset + tail.length);
      const stored = Buffer.alloc(tail.length);
      await handle.read(stored, 0, stored.length, offset);
      assert.deepEqual(stored, tail);
    } finally {
      await handle.close();
    }
    assert.equal((await h.request(id, { method: "DELETE" })).status, 200);
  },
);

test("resume after restart, parallel and out-of-order chunks, checksums and finalization", async (t) => {
  const h = await harness(t);
  const id = key();
  const first = Buffer.alloc(MiB, 7),
    second = Buffer.alloc(MiB, 8),
    last = Buffer.from("tail");
  assert.equal(
    (await h.json("admin", { chunkSize: MiB, minFree: 0 }, "admin")).status,
    200,
  );
  assert.equal(
    (await h.init(id, first.length + second.length + last.length)).status,
    201,
  );
  assert.equal((await h.request(id + "/status", { user: "" })).status, 401);
  assert.equal((await h.request(id + "/status", { user: "bob" })).status, 404);
  assert.equal((await h.json(id + "/complete", {})).status, 409);
  assert.equal((await h.put(id, 2, last, sha(first))).status, 422);
  assert.equal((await h.put(id, 1, last)).status, 400);
  assert.equal((await h.put(id, 3, last)).status, 400);
  const parallel = await Promise.all([h.put(id, 2, last), h.put(id, 0, first)]);
  assert.deepEqual(
    parallel.map((response) => response.status),
    [200, 200],
  );
  assert.equal((await h.put(id, 0, first)).status, 200);
  assert.equal((await h.put(id, 2, Buffer.from("else"))).status, 409);
  h.restart();
  const status = await (await h.request(id + "/status")).json();
  assert.equal(status.receivedBytes, MiB + 4);
  assert.deepEqual(Object.keys(status.hashes), ["0", "2"]);
  assert.equal((await h.put(id, 1, second)).status, 200);
  const handle = await open(join(h.folder, id + ".part"), "r+");
  try {
    await handle.write(Buffer.from([0]), 0, 1, MiB);
  } finally {
    await handle.close();
  }
  assert.equal((await h.complete(id)).status, 422);
  const rejected = await (await h.request(id + "/status")).json();
  assert.deepEqual(Object.keys(rejected.hashes), ["0", "2"]);
  assert.equal((await h.put(id, 1, second)).status, 200);
  const results = await Promise.all([h.complete(id), h.complete(id)]);
  assert.deepEqual(
    await Promise.all(results.map((response) => response.json())),
    [{ attachment: id }, { attachment: id }],
  );
  assert.equal(h.staged.size, 1);
  assert.equal(
    (await h.request("download/" + id, { user: "bob" })).status,
    404,
  );
  const download = await h.request("download/" + id);
  assert.equal(download.status, 200);
  assert.equal(
    sha(Buffer.from(await download.arrayBuffer())),
    sha(Buffer.concat([first, second, last])),
  );
  const range = await h.request("download/" + id, {
    headers: { range: "bytes=-4" },
  });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "tail");
});

test("expiration, cancellation, settings, quota, rate and minimum disk floor", async (t) => {
  const h = await harness(t);
  const id = key(),
    other = key();
  assert.equal((await h.request("admin")).status, 403);
  assert.equal(
    (await h.json("admin", { chunkSize: 33 * MiB }, "admin")).status,
    400,
  );
  assert.equal(
    (await h.json("admin", { quota: MiB, sessions: 1, minFree: 0 }, "admin"))
      .status,
    200,
  );
  assert.equal((await h.init(id, MiB)).status, 201);
  assert.equal((await h.init(other, 0)).status, 429);
  assert.equal(
    (await h.request(id, { method: "DELETE", user: "bob" })).status,
    404,
  );
  assert.equal((await h.request(id, { method: "DELETE" })).status, 200);
  assert.deepEqual(await readdir(h.folder), ["settings.json"]);
  assert.equal((await h.init(other, MiB + 1)).status, 507);
  const response = await h.json(
    "admin",
    { quota: 16 * MiB, minFree: 1024 ** 4 },
    "admin",
  );
  assert.equal(response.status, 200);
  const space = await response.json();
  if (space.availableBytes < 1024 ** 4)
    assert.equal((await h.init(id, 1)).status, 507);
  assert.equal(
    (await h.json("admin", { minFree: 0, expiryHours: 1 }, "admin")).status,
    200,
  );
  assert.equal((await h.init(id, 0)).status, 201);
  const path = join(h.folder, id + ".json");
  const session = JSON.parse(await readFile(path, "utf8"));
  await writeFile(
    path,
    JSON.stringify({ ...session, touched: Date.now() - 7200000 }),
  );
  h.restart();
  assert.equal((await h.request(id + "/status")).status, 410);
  await h.cleanup();
  assert.equal((await h.request(id + "/status")).status, 404);
  assert.equal((await h.init(other, 0)).status, 201);
  assert.equal((await h.complete(other)).status, 200);
  assert.equal(
    (await h.request("download/" + other)).headers.get("content-length"),
    "0",
  );
  assert.equal(
    (await h.json("admin", { requestsPerMinute: 10 }, "admin")).status,
    200,
  );
  const results = await Promise.all(
    Array.from({ length: 12 }, () => h.request("config", { user: "bob" })),
  );
  assert.ok(
    results.some(
      (response) =>
        response.status === 429 && response.headers.has("retry-after"),
    ),
  );
});

for (const size of [101 * MiB + 19, 1024 * MiB + 17]) {
  test(
    "generated " + size + "-byte upload through a 100 MB per-request proxy",
    {
      skip: size > 1024 * MiB && !process.env.RARRCORD_LARGE_UPLOAD_TEST,
      timeout: 180000,
    },
    async (t) => {
      const h = await harness(t);
      const id = key();
      assert.equal(
        (await h.json("admin", { minFree: 0 }, "admin")).status,
        200,
      );
      const tooLarge = await new Promise((resolve, reject) => {
        const request = rawRequest(
          h.base + "/init",
          { method: "POST", headers: { "content-length": requestLimit + 1 } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on("error", reject);
        request.flushHeaders();
      });
      assert.equal(tooLarge, 413);
      const response = await h.init(id, size);
      assert.equal(response.status, 201, await response.clone().text());
      const { chunkSize } = await response.json();
      const count = Math.ceil(size / chunkSize);
      const expected = createHash("sha256");
      for (let next = 0; next < count; next += 4) {
        const results = await Promise.all(
          Array.from({ length: Math.min(4, count - next) }, (_, index) => {
            const number = next + index;
            const bytes = Buffer.alloc(
              chunkLength(size, chunkSize, number),
              number % 251,
            );
            expected.update(bytes);
            return h.put(id, number, bytes);
          }),
        );
        assert.ok(
          results.every((result) => result.status === 200),
          results.map((result) => result.status),
        );
      }
      assert.equal((await h.complete(id)).status, 200);
      const downloaded = await h.request("download/" + id);
      const actual = createHash("sha256");
      let length = 0;
      for await (const chunk of downloaded.body) {
        length += chunk.length;
        actual.update(chunk);
      }
      assert.equal(length, size);
      assert.equal(actual.digest("hex"), expected.digest("hex"));
    },
  );
}
