import { createServer, request } from "node:http";
import { Transform } from "node:stream";

export const requestLimit = 100_000_000;

export function cappedProxy(
  target,
  { latencyMs = 0, drop = () => false } = {},
) {
  return createServer((incoming, outgoing) => {
    if (Number(incoming.headers["content-length"] ?? 0) > requestLimit) {
      outgoing.writeHead(413, { connection: "close" }).end();
      incoming.resume();
      return;
    }
    if (drop(incoming)) {
      incoming.socket.destroy();
      return;
    }
    setTimeout(() => {
      if (incoming.destroyed) return;
      const upstream = request(
        target + incoming.url,
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
          response.on("error", () => outgoing.destroy());
        },
      );
      upstream.on("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(502).end();
        else outgoing.destroy();
      });
      let bytes = 0;
      const cap = new Transform({
        transform(chunk, encoding, done) {
          bytes += chunk.length;
          if (bytes > requestLimit) {
            outgoing.writeHead(413, { connection: "close" }).end();
            upstream.destroy();
            done();
          } else done(null, chunk);
        },
      });
      incoming.on("aborted", () => upstream.destroy());
      outgoing.on("close", () => {
        if (!outgoing.writableFinished) upstream.destroy();
      });
      incoming.pipe(cap).pipe(upstream);
    }, latencyMs);
  });
}
