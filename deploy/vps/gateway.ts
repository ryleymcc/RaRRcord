import { createServer, request as proxyRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { installRealtime } from "./realtime.ts";
import { diskKey, installUploads, uploadSecret } from "./uploads.ts";

const port = Number(process.env.RARRCORD_PORT ?? 3000);
const upstreamPort = Number(process.env.RARRCORD_WORKER_PORT ?? 3001);
const host = process.env.RARRCORD_HOST ?? "0.0.0.0";
const origin = process.env.RARRCORD_PUBLIC_ORIGIN ?? "https://rarrcord.api1.ca";
if (
  new URL(origin).protocol !== "https:" ||
  new URL(origin).origin !== origin
) {
  throw new Error("RARRCORD_PUBLIC_ORIGIN must be an HTTPS origin");
}
const upstream = "http://127.0.0.1:" + upstreamPort;
const enabled = process.env.RARRCORD_REALTIME !== "0";
const config =
  process.env.RARRCORD_WRANGLER_CONFIG ?? "dist/server/wrangler.json";
const persisted = process.env.RARRCORD_STATE ?? "/data";
const commit = process.env.RARRCORD_COMMIT ?? "";
const build = readFileSync(
  process.env.RARRCORD_RELEASE_FILE ??
    new URL("../../.release-id", import.meta.url),
  "utf8",
).trim();
const secret = uploadSecret();
const uploads = installUploads(persisted, upstream, origin, secret);
const worker = spawn(
  process.execPath,
  [
    "--import",
    "./scripts/sites-env.mjs",
    "./node_modules/wrangler/bin/wrangler.js",
    "dev",
    "--config",
    config,
    "--local",
    "--persist-to",
    persisted,
    "--ip",
    "127.0.0.1",
    "--port",
    String(upstreamPort),
    "--inspector-port",
    "0",
    "--var",
    "RARRCORD_PUBLIC_ORIGIN:" + origin,
    "--var",
    "RARRCORD_UPLOAD_TOKEN:" + secret,
  ],
  { stdio: ["ignore", "inherit", "inherit"], windowsHide: true },
);
const cert = process.env.RARRCORD_TLS_CERT;
const key = process.env.RARRCORD_TLS_KEY;
const headersTimeout = 15_000;
const server =
  cert && key
    ? createHttpsServer({
        cert: readFileSync(cert),
        key: readFileSync(key),
        headersTimeout,
      })
    : createServer({ headersTimeout });
const heartbeatMs = Number(process.env.RARRCORD_HEARTBEAT_MS ?? 12_000);
if (
  !Number.isInteger(heartbeatMs) ||
  heartbeatMs < 1_000 ||
  heartbeatMs > 18_000
) {
  throw new Error("RARRCORD_HEARTBEAT_MS must be between 1000 and 18000");
}
const realtime = installRealtime(server, {
  origin,
  upstream,
  enabled,
  heartbeatMs,
});
let workerExit = false;
let stopping = false;
let healthy = false;

function shutdown(status: number) {
  if (stopping) return;
  stopping = true;
  healthy = false;
  realtime.close();
  uploads.close();
  server.close(() => {
    if (!workerExit) worker.kill();
  });
  setTimeout(() => {
    server.closeAllConnections();
    if (!workerExit) worker.kill();
    process.exit(status);
  }, 5_000).unref();
  process.exitCode = status;
}

worker.once("error", () => shutdown(1));
worker.once("exit", () => {
  workerExit = true;
  shutdown(stopping ? Number(process.exitCode ?? 0) : 1);
});
process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));

server.on("request", async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const match = /^\/api\/ra\/(realtime(?:-access)?)(?:\/|$)/.test(url.pathname);
  // The loopback Worker is private. Block the internal read routes, including
  // paths that normalize on the receiving side.
  if (
    match ||
    url.pathname === "/api/ra/upload-internal" ||
    (url.pathname === "/ws" && request.method !== "GET")
  ) {
    response.writeHead(404).end();
    return;
  }
  if (url.pathname.startsWith("/api/ra/upload/")) {
    await uploads.request(
      request,
      response,
      url.pathname.slice("/api/ra/upload/".length),
    );
    return;
  }
  if (url.pathname === "/ws") {
    response
      .writeHead(enabled ? 426 : 404, { "cache-control": "no-store" })
      .end();
    return;
  }
  if (!healthy && url.pathname === "/healthz") {
    response.writeHead(503, { "cache-control": "no-store" }).end();
    return;
  }

  const path = url.pathname.startsWith("/api/ra/")
    ? url.pathname.slice(8)
    : url.pathname.slice(1);
  const guarded = request.method === "POST" && realtime.isSecurityWrite(path);
  let buffered: Buffer | undefined;
  if (guarded) {
    // Read bounded bodies before blocking deliveries so a slow upload cannot suspend the chat.
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > 80_000) {
          response.writeHead(413, { connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      buffered = Buffer.concat(chunks);
    } catch {
      response.destroy();
      return;
    }
  }
  const finish = guarded ? realtime.beginWrite(path) : () => {};
  const forwardedHeaders: Record<string, string | string[] | undefined> = {
    ...request.headers,
    connection: "keep-alive",
  };
  delete forwardedHeaders["x-rarrcord-upload-token"];
  delete forwardedHeaders["x-rarrcord-upload-media"];
  const fileKey = url.searchParams.get("key") ?? "";
  if (path === "attachment" && diskKey.test(fileKey)) {
    const media = uploads.media(fileKey);
    if (media)
      Object.assign(forwardedHeaders, { "x-rarrcord-upload-media": media });
  }
  const forward = proxyRequest(
    upstream + url.pathname + url.search,
    {
      method: request.method,
      headers: forwardedHeaders,
    },
    (result) => {
      const headers = { ...result.headers };
      const diskFile = headers["x-rarrcord-upload-file"];
      if (request.method === "POST" && (result.statusCode ?? 500) < 400) {
        realtime.committed(
          path,
          new Headers(
            Object.entries(result.headers).flatMap(([name, value]) =>
              typeof value === "string" ? [[name, value]] : [],
            ),
          ),
        );
      }
      finish();
      for (const name of Object.keys(headers))
        if (name.startsWith("x-rarrcord-")) delete headers[name];
      if (path === "session")
        headers["x-rarrcord-realtime"] = enabled ? "1" : "0";
      if (path === "healthz") {
        headers["x-rarrcord-release"] = build;
        if (commit) headers["x-rarrcord-commit"] = commit;
      }
      if (
        path === "attachment" &&
        result.statusCode === 200 &&
        diskFile === fileKey
      ) {
        result.resume();
        void uploads.download(request, response, fileKey, headers);
        return;
      }
      response.writeHead(result.statusCode ?? 502, headers);
      result.on("error", (error) => response.destroy(error));
      result.pipe(response);
    },
  );
  forward.setTimeout(120_000, () => forward.destroy());
  forward.on("error", () => {
    finish();
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.on("aborted", () => forward.destroy());
  response.on("close", () => {
    if (!response.writableFinished && request.method !== "POST")
      forward.destroy();
  });
  if (buffered) forward.end(buffered);
  else request.pipe(forward);
});

server.on("error", () => shutdown(1));
await new Promise<void>((resolve) => server.listen(port, host, resolve));
for (let attempt = 0; !stopping && attempt < 90; attempt++) {
  const response = await fetch(upstream + "/healthz", {
    signal: AbortSignal.timeout(1_000),
  }).catch(() => null);
  if (response?.ok) {
    healthy = true;
    void uploads.cleanup();
    await response.body?.cancel();
    console.info(
      JSON.stringify({
        event: "gateway.ready",
        port,
        realtime: enabled,
        build,
      }),
    );
    break;
  }
  await response?.body?.cancel();
  await delay(1_000);
}
if (!healthy && !stopping) {
  console.error(JSON.stringify({ event: "gateway.worker_unavailable" }));
  shutdown(1);
}
