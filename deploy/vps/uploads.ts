import { createHash, randomBytes } from "node:crypto";
import {
  createReadStream,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open, rename, statfs } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const MiB = 1024 * 1024;
export const diskKey = /^da770001[a-f0-9]{56}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const defaults = {
  maxBytes: 8192 * MiB,
  chunkSize: 16 * MiB,
  concurrency: 4,
  files: 2,
  retries: 5,
  quota: 16384 * MiB,
  sessions: 8,
  expiryHours: 24,
  minFree: 1024 * MiB,
  requestsPerMinute: 600,
};
const bounds: Record<keyof typeof defaults, [number, number]> = {
  maxBytes: [1, 1024 ** 4],
  chunkSize: [MiB, 32 * MiB],
  concurrency: [1, 8],
  files: [1, 4],
  retries: [0, 10],
  quota: [1, 1024 ** 4],
  sessions: [1, 32],
  expiryHours: [1, 168],
  minFree: [0, 1024 ** 4],
  requestsPerMinute: [10, 1200],
};
type Session = {
  key: string;
  owner: string;
  channel: string;
  name: string;
  size: number;
  chunkSize: number;
  touched: number;
  hashes: Record<number, string>;
  media?: string;
  staged?: boolean;
};
class UploadError extends Error {
  readonly status: number;
  readonly retryAfter: number;
  constructor(status: number, message: string, retryAfter = 2) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
function fail(status: number, message: string): never {
  throw new UploadError(status, message);
}
function send(
  response: ServerResponse,
  data: unknown,
  status = 200,
  retryAfter = 2,
) {
  response
    .writeHead(status, {
      "content-type": "application/json",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      ...(status === 429 ? { "retry-after": String(retryAfter) } : {}),
    })
    .end(JSON.stringify(data));
}
async function input(request: IncomingMessage) {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > 4096) fail(413, "Upload metadata is too large.");
    parts.push(part);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data))
      return data as Record<string, unknown>;
  } catch {
    /* Invalid JSON. */
  }
  return fail(400, "Invalid upload metadata.");
}
export function chunkLength(size: number, chunkSize: number, index: number) {
  const offset = index * chunkSize;
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !Number.isSafeInteger(offset) ||
    offset >= size
  )
    fail(400, "Invalid chunk index.");
  return Math.min(size - offset, chunkSize);
}
function atomicJSON(path: string, value: unknown) {
  writeFileSync(path + ".tmp", JSON.stringify(value), { mode: 0o600 });
  renameSync(path + ".tmp", path);
}
function imageType(header: Buffer) {
  const ascii = header.toString("latin1");
  if (header[0] === 137 && ascii.slice(1, 4) === "PNG") return "image/png";
  if (header[0] === 255 && header[1] === 216 && header[2] === 255)
    return "image/jpeg";
  if (/^GIF8[79]a/.test(ascii)) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP")
    return "image/webp";
  return "application/octet-stream";
}

export function installUploads(
  root: string,
  upstream: string,
  origin: string,
  secret: string,
) {
  const folder = join(root, "uploads-v1");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const settingsPath = join(folder, "settings.json");
  const settings = { ...defaults };
  const validateSettings = (value: Record<string, unknown>) => {
    const next = { ...settings };
    for (const key of Object.keys(value) as (keyof typeof defaults)[]) {
      const range = bounds[key];
      const n = value[key];
      if (
        !Array.isArray(range) ||
        typeof n !== "number" ||
        !Number.isSafeInteger(n) ||
        n < range[0] ||
        n > range[1]
      )
        fail(400, "Upload setting out of range (" + key + ").");
      next[key] = n;
    }
    return next;
  };
  if (readdirSync(folder).includes("settings.json"))
    Object.assign(
      settings,
      validateSettings(JSON.parse(readFileSync(settingsPath, "utf8"))),
    );
  const metadata = (key: string) => join(folder, key + ".json");
  const part = (key: string) => join(folder, key + ".part");
  const data = (key: string) => join(folder, key + ".file");
  const sessions = new Map<string, Session>();
  const files = new Set<string>();
  const names = readdirSync(folder);
  for (const name of names) {
    const key = name.slice(0, 64);
    if (!diskKey.test(key)) continue;
    if (name === key + ".file") files.add(key);
    if (name === key + ".json")
      sessions.set(key, JSON.parse(readFileSync(metadata(key), "utf8")));
  }
  for (const name of names) {
    const key = name.slice(0, 64);
    if (
      (name.endsWith(".json.tmp") &&
        (diskKey.test(key) || name === "settings.json.tmp")) ||
      (diskKey.test(key) && name === key + ".part" && !sessions.has(key))
    )
      rmSync(join(folder, name), { force: true });
  }
  // Recover a rename that happened before startup completed or a response was lost.
  const active = new Map<string, Set<number>>();
  const verifying = new Map<
    string,
    { job: Promise<void>; abort: AbortController }
  >();
  const verifyErrors = new Map<string, string>();
  const busy = new Set<string>();
  const rates = new Map<string, { minute: number; hits: number }>();
  let transfers = 0;
  let internalRequests = 0;
  let allocating = false;
  let sweeping = false;
  let sweepCursor = "";
  const expiry = () => settings.expiryHours * 3600000;
  function persist(session: Session, changes: Partial<Session>) {
    const updated = { ...session, ...changes };
    atomicJSON(metadata(session.key), updated);
    Object.assign(session, updated);
  }
  function remove(session: Session) {
    rmSync(part(session.key), { force: true });
    rmSync(data(session.key), { force: true });
    rmSync(metadata(session.key), { force: true });
    files.delete(session.key);
    sessions.delete(session.key);
    verifyErrors.delete(session.key);
  }
  async function internal(
    request: IncomingMessage | null,
    action: string,
    payload: unknown,
  ) {
    if (internalRequests >= 16) fail(429, "The upload service is busy.");
    internalRequests++;
    try {
      const response = await fetch(upstream + "/api/ra/upload-internal", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "x-rarrcord-upload-token": secret,
          connection: "close",
          cookie: request ? (request.headers.cookie ?? "-") : "",
        },
        body: JSON.stringify({ action, ...(payload as object) }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await response.text();
      if (!response.headers.get("content-type")?.includes("application/json")) {
        console.warn(
          "Unexpected upload authorization response",
          action,
          response.status,
        );
        fail(503, "Upload authorization is temporarily unavailable.");
      }
      return new Response(body, {
        status: response.status,
        headers: response.headers,
      });
    } finally {
      internalRequests--;
    }
  }
  async function authorize(
    request: IncomingMessage,
    channel?: string,
    admin = false,
    owner?: string,
  ) {
    const response = await internal(request, admin ? "admin" : "access", {
      channel,
      owner,
    });
    const result = (await response.json()) as { id: string; error?: string };
    if (!response.ok)
      fail(response.status, result.error ?? "Upload access denied.");
    return result.id;
  }
  function limit(owner: string) {
    const minute = Math.floor(Date.now() / 60000);
    const previous = rates.get(owner);
    const hits = previous?.minute === minute ? previous.hits + 1 : 1;
    if (hits > settings.requestsPerMinute)
      throw new UploadError(
        429,
        "Upload rate limit reached. Try again shortly.",
        Math.max(1, Math.ceil(((minute + 1) * 60000 - Date.now()) / 1000)),
      );
    rates.set(owner, { minute, hits });
  }
  async function capacity() {
    const disk = await statfs(folder);
    return {
      availableBytes: disk.bavail * disk.bsize,
      capacityBytes: disk.blocks * disk.bsize,
    };
  }
  const received = (session: Session) =>
    Object.keys(session.hashes).reduce(
      (sum, index) =>
        sum + chunkLength(session.size, session.chunkSize, Number(index)),
      0,
    );
  const status = (session: Session) => ({
    id: session.key,
    size: session.size,
    chunkSize: session.chunkSize,
    hashes: session.hashes,
    receivedBytes: received(session),
    verifying: verifying.has(session.key),
    verified: files.has(session.key),
    concurrency: settings.concurrency,
    files: settings.files,
    retries: settings.retries,
  });
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      const old = [...sessions.values()].filter(
        (session) =>
          Date.now() - session.touched >= expiry() &&
          !active.has(session.key) &&
          !verifying.has(session.key) &&
          !busy.has(session.key),
      );
      for (const session of old) if (!files.has(session.key)) remove(session);
      const completed = old
        .filter((session) => files.has(session.key))
        .sort((left, right) => left.key.localeCompare(right.key));
      const next = completed.findIndex((session) => session.key > sweepCursor);
      const candidates = completed.slice(
        Math.max(next, 0),
        Math.max(next, 0) + 200,
      );
      for (let index = 0; index < candidates.length; index += 100) {
        const batch = candidates.slice(index, index + 100);
        const result = await internal(null, "references", {
          keys: batch.map((session) => session.key),
        });
        if (!result.ok) return;
        const kept = new Set((await result.json()) as string[]);
        sweepCursor = batch[batch.length - 1].key;
        for (const session of batch)
          if (
            !kept.has(session.key) &&
            Date.now() - session.touched >= expiry() &&
            !busy.has(session.key)
          )
            remove(session);
      }
      const minute = Math.floor(Date.now() / 60000);
      for (const [owner, rate] of rates)
        if (rate.minute < minute) rates.delete(owner);
    } catch (error) {
      console.warn(
        "Upload cleanup failed",
        error instanceof Error ? error.name : "unknown",
      );
    } finally {
      sweeping = false;
    }
  }
  const timer = setInterval(() => void sweep(), 60000);
  timer.unref();

  async function chunk(
    request: IncomingMessage,
    session: Session,
    index: number,
  ) {
    const length = chunkLength(session.size, session.chunkSize, index);
    const checksum = request.headers["x-chunk-sha256"];
    if (typeof checksum !== "string" || !hashPattern.test(checksum))
      fail(400, "Missing or invalid SHA-256 checksum.");
    if (request.headers["content-type"] !== "application/octet-stream")
      fail(415, "Send a binary chunk.");
    if (
      request.headers["content-length"] !== undefined &&
      request.headers["content-length"] !== String(length)
    )
      fail(400, "Unexpected chunk length.");
    const { key } = session;
    if (session.hashes[index] && session.hashes[index] !== checksum)
      fail(409, "Chunk conflicts with an uploaded chunk.");
    const duplicate = !!session.hashes[index];
    if ((files.has(key) && !duplicate) || verifying.has(key) || busy.has(key))
      fail(409, "Upload is being finalized.");
    if (
      !active.has(key) &&
      [...active.keys()].filter(
        (id) => sessions.get(id)?.owner === session.owner,
      ).length >= settings.files
    )
      fail(429, "Too many files are uploading at once.");
    const indices = active.get(key) ?? new Set<number>();
    if (
      indices.has(index) ||
      indices.size >= settings.concurrency ||
      transfers >= 24
    )
      fail(429, "Too many chunks in flight.");
    const hash = createHash("sha256");
    indices.add(index);
    active.set(key, indices);
    transfers++;
    try {
      if (
        !duplicate &&
        (await capacity()).availableBytes < settings.minFree + length
      )
        fail(507, "The server does not have enough free disk space.");
      const handle = duplicate ? null : await open(part(key), "r+");
      try {
        let bytes = 0;
        for await (const buffer of request.iterator({
          destroyOnReturn: false,
        })) {
          if (bytes + buffer.length > length) fail(413, "Chunk is too large.");
          hash.update(buffer);
          if (handle) {
            let written = 0;
            while (written < buffer.length) {
              const result = await handle.write(
                buffer,
                written,
                buffer.length - written,
                index * session.chunkSize + bytes + written,
              );
              if (!result.bytesWritten) fail(507, "Unable to write the chunk.");
              written += result.bytesWritten;
            }
          }
          bytes += buffer.length;
        }
        if (bytes !== length || hash.digest("hex") !== checksum)
          fail(422, "Chunk checksum or length did not match.");
        await handle?.datasync();
        persist(session, {
          hashes: { ...session.hashes, [index]: checksum },
          touched: Date.now(),
        });
      } finally {
        await handle?.close();
      }
    } finally {
      transfers--;
      indices.delete(index);
      if (!indices.size) active.delete(key);
    }
  }

  async function verify(session: Session, signal: AbortSignal) {
    const path = part(session.key);
    const head = Buffer.alloc(16);
    const handle = await open(path, "r");
    try {
      if ((await handle.stat()).size !== session.size)
        fail(422, "Stored file length did not match.");
      await handle.read(head, 0, head.length, 0);
    } finally {
      await handle.close();
    }
    for (
      let index = 0;
      index < Math.ceil(session.size / session.chunkSize);
      index++
    ) {
      const hash = createHash("sha256");
      const start = index * session.chunkSize;
      const end =
        start + chunkLength(session.size, session.chunkSize, index) - 1;
      for await (const buffer of createReadStream(path, {
        start,
        end,
        highWaterMark: 256 * 1024,
        signal,
      }))
        hash.update(buffer);
      if (hash.digest("hex") !== session.hashes[index]) {
        const hashes = { ...session.hashes };
        delete hashes[index];
        persist(session, { hashes });
        fail(422, "Stored chunk failed verification. Resume to resend it.");
      }
    }
    signal.throwIfAborted();
    persist(session, { media: imageType(head), touched: Date.now() });
    await rename(path, data(session.key));
    files.add(session.key);
  }

  async function route(
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
  ) {
    if (request.method !== "GET" && request.headers.origin !== origin)
      fail(403, "This request must come from RaRRcord.");
    if (path === "config" && request.method === "GET") {
      limit(await authorize(request));
      return send(response, { files: settings.files });
    }
    if (path === "admin") {
      const owner = await authorize(request, undefined, true);
      limit(owner);
      if (request.method === "POST") {
        const next = validateSettings(await input(request));
        atomicJSON(settingsPath, next);
        Object.assign(settings, next);
      } else if (request.method !== "GET") fail(405, "Method unsupported.");
      const rows = [...sessions.values()];
      const incomplete = rows.filter((session) => !session.staged);
      return send(response, {
        settings,
        ...(await capacity()),
        active: new Set([...active.keys(), ...verifying.keys(), ...busy]).size,
        incomplete: incomplete.length,
        reservedBytes: incomplete.reduce(
          (sum, session) => sum + session.size,
          0,
        ),
        storedBytes: rows
          .filter((session) => files.has(session.key))
          .reduce((sum, session) => sum + session.size, 0),
      });
    }
    if (path === "init" && request.method === "POST") {
      const body = await input(request);
      const { channel, name, size } = body;
      const id =
        body.id === undefined
          ? "da770001" + randomBytes(28).toString("hex")
          : body.id;
      if (
        typeof channel !== "string" ||
        !channel ||
        channel.length > 64 ||
        typeof name !== "string" ||
        !name ||
        name.length > 512 ||
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        typeof id !== "string" ||
        !diskKey.test(id)
      )
        fail(400, "Invalid file metadata.");
      const owner = await authorize(request, channel);
      limit(owner);
      const existing = sessions.get(id);
      if (existing) {
        if (existing.owner !== owner) fail(404, "Upload unavailable.");
        if (
          existing.channel !== channel ||
          existing.name !== name ||
          existing.size !== size
        )
          fail(409, "Upload metadata changed.");
        if (Date.now() - existing.touched >= expiry())
          fail(410, "Upload session expired. Start the upload again.");
        persist(existing, { touched: Date.now() });
        return send(response, status(existing));
      }
      if (size > settings.maxBytes)
        fail(413, "This file exceeds the server file size limit.");
      if (Math.ceil(size / settings.chunkSize) > 16384)
        fail(
          413,
          "This file requires too many chunks. Increase the server chunk size.",
        );
      if (allocating)
        fail(429, "The server is reserving storage. Try again shortly.");
      allocating = true;
      try {
        const rows = [...sessions.values()];
        const mine = rows.filter((session) => session.owner === owner);
        if (
          mine.filter((session) => !session.staged).length >= settings.sessions
        )
          fail(429, "Too many unfinished uploads. Finish or cancel one first.");
        if (
          mine.reduce((sum, session) => sum + session.size, 0) + size >
          settings.quota
        )
          fail(507, "Your attachment storage quota is full.");
        const unfilled = rows
          .filter((session) => !files.has(session.key))
          .reduce((sum, session) => sum + session.size - received(session), 0);
        if (
          (await capacity()).availableBytes - unfilled - size <
          settings.minFree
        )
          fail(507, "The server does not have enough free disk space.");
        const session: Session = {
          key: id,
          owner,
          channel,
          name,
          size,
          chunkSize: settings.chunkSize,
          touched: Date.now(),
          hashes: {},
        };
        // An orphan created before metadata was committed is safe to replace.
        const handle = await open(part(id), "w", 0o600);
        await handle.close();
        persist(session, {});
        sessions.set(id, session);
        return send(response, status(session), 201);
      } finally {
        allocating = false;
      }
    }
    const match = /^([a-f0-9]{64})(?:\/(status|complete|chunks\/(\d+)))?$/.exec(
      path,
    );
    const session = match && sessions.get(match[1]);
    const deleting = request.method === "DELETE" && !match?.[2];
    const owner = await authorize(
      request,
      deleting ? undefined : session?.channel,
      false,
      session?.owner,
    );
    limit(owner);
    if (
      !session ||
      session.owner !== owner ||
      !match ||
      sessions.get(session.key) !== session
    )
      fail(404, "Upload unavailable.");
    const { key } = session;
    if (deleting) {
      if (busy.has(key) || active.has(key))
        fail(409, "Wait for the in-flight upload work before canceling.");
      busy.add(key);
      try {
        const inFlight = verifying.get(key);
        inFlight?.abort.abort();
        await inFlight?.job;
        if (files.has(key)) {
          const result = await internal(request, "cancel", { key, owner });
          const body = await result.json();
          if (!result.ok) return send(response, body, result.status);
        }
        remove(session);
        return send(response, { ok: true });
      } finally {
        busy.delete(key);
      }
    }
    if (Date.now() - session.touched >= expiry())
      fail(410, "Upload session expired. Start the upload again.");
    if (request.method === "GET" && match[2] === "status") {
      persist(session, { touched: Date.now() });
      return send(response, status(session));
    }
    if (request.method === "PUT" && match[3] !== undefined) {
      await chunk(request, session, Number(match[3]));
      return send(response, { ok: true });
    }
    if (request.method === "POST" && match[2] === "complete") {
      if (busy.has(key)) fail(429, "This file is being finalized.");
      if (!files.has(key)) {
        const error = verifyErrors.get(key);
        if (error) {
          verifyErrors.delete(key);
          fail(422, error);
        }
        if (active.has(key) || received(session) !== session.size)
          fail(409, "Upload has missing chunks.");
        if (!verifying.has(key)) {
          if (verifying.size >= 2)
            fail(429, "The server is verifying other uploads.");
          const abort = new AbortController();
          const job = verify(session, abort.signal)
            .catch((error) => {
              verifyErrors.set(
                key,
                error instanceof UploadError
                  ? error.message
                  : "File verification failed. Try again.",
              );
            })
            .finally(() => verifying.delete(key));
          verifying.set(key, { job, abort });
        }
        return send(response, { verifying: true }, 202);
      }
      busy.add(key);
      try {
        const result = await internal(request, "stage", {
          channel: session.channel,
          key,
          name: session.name,
          media: session.media,
        });
        const body = await result.json();
        if (result.ok) persist(session, { touched: Date.now(), staged: true });
        return send(response, body, result.status);
      } finally {
        busy.delete(key);
      }
    }
    fail(405, "Method unsupported.");
  }
  return {
    close: () => clearInterval(timer),
    cleanup: sweep,
    media: (key: string) => sessions.get(key)?.media,
    async request(
      request: IncomingMessage,
      response: ServerResponse,
      path: string,
    ) {
      try {
        await route(request, response, path);
      } catch (error) {
        if (response.destroyed) return;
        if (error instanceof UploadError)
          send(
            response,
            { error: error.message },
            error.status,
            error.retryAfter,
          );
        else if ((error as NodeJS.ErrnoException).code === "ENOSPC")
          send(response, { error: "The server ran out of disk space." }, 507);
        else {
          const action = path.split("/").at(-1);
          console.warn(
            "Upload operation failed",
            request.method,
            action && !diskKey.test(action) ? action.slice(0, 32) : "session",
            error instanceof Error ? error.name : "unknown",
            (error as NodeJS.ErrnoException).code,
          );
          send(
            response,
            { error: "The upload service could not complete this request." },
            503,
          );
        }
      } finally {
        if (!request.destroyed && !request.complete) request.resume();
      }
    },
    async download(
      request: IncomingMessage,
      response: ServerResponse,
      key: string,
      headers: Record<string, string | string[] | undefined>,
    ) {
      const session = sessions.get(key);
      if (!session || !files.has(key)) return response.writeHead(404).end();
      const size = session.size;
      let start = 0,
        end = size - 1,
        code = 200;
      headers["accept-ranges"] = "bytes";
      const range = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range ?? "");
      if (
        range &&
        (range[1] || range[2]) &&
        (!request.headers["if-range"] ||
          request.headers["if-range"] === headers.etag)
      ) {
        start = range[1]
          ? Number(range[1])
          : Math.max(0, size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
        if (start > end)
          return response
            .writeHead(416, { "content-range": "bytes */" + size })
            .end();
        code = 206;
        headers["content-range"] = "bytes " + start + "-" + end + "/" + size;
      }
      delete headers["transfer-encoding"];
      headers["content-length"] = String(end - start + 1);
      response.writeHead(code, headers);
      if (!size) return response.end();
      await pipeline(
        createReadStream(data(key), { start, end }),
        response,
      ).catch(() => response.destroy());
    },
  };
}
export const uploadSecret = () => randomBytes(32).toString("hex");
