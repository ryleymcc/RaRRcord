
# Resumable attachment uploads

On the Docker VPS, RaRRcord sends chat attachments as raw binary chunks through the existing Cloudflare-proxied hostname. Each chunk is at most 32 MiB. Cloudflare Free and Pro allow up to 100 MB per incoming request, and a zone can configure a lower limit. [Cloudflare HTTP 413 documentation](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)

## VPS configuration

- Add the upload location from [the Nginx example](../deploy/vps/nginx-websocket.example.conf) to the existing RaRRcord TLS server. It sets a 33 MiB request cap and streams request bodies to port 3000 over the existing private network. Validate the live configuration with nginx -t before rollout.
- Keep Cloudflare proxying and the existing hostname. The application uses the existing HTTPS origin for browser writes. Verify the Cloudflare zone cap accommodates the chosen chunk size.
- Preserve the Compose data volume at /data. Upload files, metadata, and administrator settings live in /data/uploads-v1 alongside the existing D1 and R2 state. Back up the volume with the application stopped or use a consistent volume snapshot.
- Container startup applies the additive publication ledger migration. Existing R2 attachments still download through the same API. A rollback to an image predating this feature temporarily makes new disk-backed attachments unavailable until the application returns to a compatible release. Retain the data directory and migration during recovery.

The [test proxy](../scripts/upload-proxy.mjs) rejects requests over 100,000,000 bytes. The upload suite checks a single oversized request gets HTTP 413 and downloads the chunked result through the same proxy. Hosted and development builds that run without the VPS gateway retain the original multipart attachment transport.

## Administration

Open **Administration → Settings → Attachment uploads**. The server persists and validates every setting.

| Setting | Initial value | Allowed range |
| --- | ---: | ---: |
| Maximum file size | 8 GiB | 1 byte–1 TiB |
| Chunk size | 16 MiB | 1–32 MiB |
| Parallel chunks per file | 4 | 1–8 |
| Parallel files per user | 2 | 1–4 |
| Retries per chunk | 5 | 0–10 |
| Attachment storage quota per user | 16 GiB | 1 byte–1 TiB |
| Unfinished sessions per user | 8 | 1–32 |
| Session inactivity limit | 24 hours | 1–168 hours |
| Minimum free disk space | 1 GiB | 0–1 TiB |
| Upload requests per user per minute | 600 | 10–1,200 |

Each upload can use up to 16,384 chunks, so the effective file limit is also bounded by the configured chunk size. Active sessions retain their original chunk size. Disk reservations count the entire declared size and include unfinished files. Quota counts disk-backed attachments and incomplete sessions. Historical R2 uploads are excluded from this quota. The gateway also limits simultaneous verification, chunk requests, and authorization calls across users.

The panel shows in-flight files, incomplete files, reserved and stored bytes, and volume capacity. Finished files remain on disk while a live message or unexpired staged attachment references them. Cleanup runs at startup and every minute and respects the inactivity window. If a channel or message is deleted, the associated disk space becomes available after the inactivity window and cleanup pass.

## Transfer and recovery

1. **POST /api/ra/upload/init** records the client-generated session ID, channel, file name, and declared size. Repeating initialization with matching metadata returns the current session.
2. **PUT /api/ra/upload/{id}/chunks/{index}** sends a binary body and its SHA-256 in **X-Chunk-SHA256**. Positional writes stream into a single partial file. The gateway records a chunk after validating and flushing it.
3. **GET /api/ra/upload/{id}/status** returns the acknowledged checksum map, byte count, chunk size, and verification state. Unlisted indices are missing. The browser stores the session ID locally and checks acknowledged chunks against the reselected file before skipping them.
4. **POST /api/ra/upload/{id}/complete** gives HTTP 202 during verification. The gateway rereads the stored bytes in order, checks each digest and the exact total length, and renames the file on the same volume. The Worker then stages the attachment transactionally. Existing message creation consumes the stage using a stable message ID.
5. **DELETE /api/ra/upload/{id}** cancels an incomplete or unsent upload and removes its files. The Worker checks whether a message already references a verified attachment before cancellation.

The Worker checks identity, live sessions, channel access, and posting restrictions through the private loopback route. The gateway bounds its authorization calls separately from realtime traffic. Downloads use the message’s access checks before streaming disk content and serving byte ranges. Profile pictures, server pictures and backgrounds, and the app logo use their existing image upload routes. Attachment transfers use the existing HTTPS origin and visibility rules.

One gateway owns the volume and coordinates its write locks. Run one gateway per upload volume. Set volume access restrictions as you would for the existing database and R2 state. Publication ledger keys remain as tombstones after deletion so a stale request cannot republish a consumed session.

## Verification and performance

~~~sh
npm test
RARRCORD_LARGE_UPLOAD_TEST=1 node --experimental-transform-types --test tests/uploads.test.mjs
npm run build
npm run test:integration
npm run test:browser
node scripts/upload-benchmark.mjs
~~~

The generated large-file suite validates exact download hashes at 105,906,195 and 1,073,741,841 bytes. On Linux it also writes a generated final chunk at a sparse offset above 4 GiB. Browser tests cover interrupted requests, pause, refresh and gateway restart, 429 retries, proxy 413, attachment previews and downloads, and chat and WebRTC during an upload. The benchmark compares the gateway disk path at 4, 8, 16 and 32 MiB with 1, 2, 4 and 8 parallel requests. The CI workflow runs the benchmark on manual dispatch and uploads the JSON Lines result with the test artifacts.

### Measured on Docker Linux

The test used Node 22 in a container limited to two CPUs and 1 GiB RAM. It sent a generated 256 MiB file per user through the 100 MB test proxy. The gateway benchmark uses a lightweight authorization and publication stub. Results measure the disk and HTTP path, including verification and finalization. Times are seconds and throughput is decimal MB/s.

| Chunk size | 1 request | 2 requests | 4 requests | 8 requests |
| --- | ---: | ---: | ---: | ---: |
| 4 MiB | 127 MB/s · 2.11 s | 170 MB/s · 1.58 s | 133 MB/s · 2.02 s | 158 MB/s · 1.70 s |
| 8 MiB | 161 MB/s · 1.67 s | 210 MB/s · 1.28 s | 150 MB/s · 1.79 s | 157 MB/s · 1.71 s |
| 16 MiB | 183 MB/s · 1.47 s | 236 MB/s · 1.14 s | 158 MB/s · 1.70 s | 185 MB/s · 1.45 s |
| 32 MiB | 200 MB/s · 1.35 s | 238 MB/s · 1.13 s | 172 MB/s · 1.56 s | 201 MB/s · 1.34 s |

With two concurrent users, the proxy added 40 ms per request and reset every thirteenth chunk request to exercise retries. CPU is expressed relative to one core. Amplification is Linux write bytes divided by payload bytes.

| Chunk size at 4 requests per file | Aggregate MB/s | Time | Peak RSS | CPU | Write amplification | Retries | Probe p95 during upload |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 MiB | 181 | 2.97 s | 181 MiB | 127% | 1.0014× | 10 | 78 ms |
| 8 MiB | 218 | 2.46 s | 128 MiB | 131% | 1.0006× | 5 | 86 ms |
| 16 MiB | 208 | 2.58 s | 134 MiB | 133% | 1.0003× | 2 | 124 ms |
| 32 MiB | 234 | 2.30 s | 128 MiB | 136% | 1.0008× | 1 | 174 ms |

The two-user runs used 512 MiB of logical file space. Each verified file replaced its partial file via rename. At 16 MiB, two requests delivered nearly the same loopback throughput as 32 MiB. Under the two-user impairment, 16 MiB halved request count versus 8 MiB and retried fewer requests, with a 5% throughput difference. The defaults use 16 MiB and start at two parallel requests, increasing to four when throughput supports it. The results represent local fixtures. The proxy models loss as complete request resets and cannot reproduce every behavior of a WAN or the live Cloudflare edge.

In a separate Chromium run against the real gateway and Worker, one browser shared a 640×360 screen over WebRTC with another browser while two chunk requests uploaded a 120 MiB attachment. Over six chat samples, the slowest WebSocket acknowledgement was 15.9 ms idle and 17.8 ms during transfer. The receiving browser displayed 29.4 fps idle and 29.5 fps during transfer. These are local sample measurements. The browser test records both samples as an artifact on each run.
