# RaRRcord WebSocket architecture

## Before this change

RaRRcord uses React and Vinext in an application Worker. The VPS runs workerd through Wrangler, with a local D1 SQLite database and local R2-compatible storage on the existing Docker volume. The Worker verifies the local identity cookie and also checks a separate application session, its expiration, and the account epoch. Channel access comes from server membership, channel membership and role permissions. Private channels also require server membership. The DM inbox uses channel membership and a per-account read cursor. Moderators can remove or time out members, and administrators can suspend or ban accounts.

Chat sent JSON over HTTP and read changes through a short HTTP poll. The same poll queried message events, typing, mentions, DM unread counts, visible voice rooms and the caller's signalling mailbox. It ran every 1.5 seconds in a visible tab, every 4.5 seconds when hidden and every 150–750 ms during a call. Each poll checked both sessions and refreshed the database-backed presence timestamp periodically. A separate 10-second interval refreshed workspace and permissions. Typing wrote an expiry into SQLite. Uploads streamed their bytes over HTTP to object storage and created chat messages. WebRTC used HTTP for offers, answers, ICE and screen-share metadata while sending media directly or through TURN. The Compose service shares a private Docker network with the TLS reverse proxy. The deploy workflow invokes the host's existing SSH deployment command. The proxy configuration and forced SSH command live outside this repository.

The Node 25 Windows baseline from merged DM commit `1f55e4f` passed 68 Node tests. Type checking and the production build passed before the DM merge. Lint reported existing hook and framework errors. The migration resolves those checks with narrowly scoped changes and ignores generated reports.

## Current request flow

```mermaid
flowchart LR
  Browser -->|HTTPS and WSS| TLS[TLS reverse proxy]
  TLS --> Node[Node HTTP and WebSocket gateway]
  Node -->|private loopback| Worker[RaRRcord Worker]
  Worker --> SQLite[(Existing SQLite volume)]
  Worker --> Files[(Existing attachment volume)]
  Browser <-->|WebRTC with optional TURN| Peers[Other call participants]
```

The gateway terminates WebSockets and streams ordinary HTTP through to the same Worker. The Worker remains responsible for authentication, channel and membership authorization, SQLite transactions, and attachment authorization. Browser commands and compatible HTTP requests invoke the same existing application routes. After a write commits, the Worker returns routing metadata to the gateway over loopback. The gateway strips internal response headers before replying to any HTTP client.

The gateway indexes connections by account and subscriptions by channel. It coalesces commit notifications and asks the Worker for authorized channel deltas and scoped read state. A browser can view one live chat at a time while the application socket also receives its inbox, unread counts, notifications, presence and call state. Administrative mutations request an HTTP workspace refresh through an authenticated invalidation. The compatibility setting `RARRCORD_REALTIME=0` returns clients to the legacy HTTP mode after reload.

A message create uses a random client ID and a unique SQLite index on the author and client ID. The message row, event row and staged-attachment consumption share a D1 batch. The acknowledgement contains the resulting message ID after commit. Client retries use the original ID. Browser pending state stays in the tab for up to a minute of automatic retries, with a manual retry or dismiss action for failed text sends. A browser reload starts a new client and reads committed history. Pending drafts and uploads from the closed tab need to be submitted again.

History returns a channel event cursor. The browser subscribes using that cursor, applies later events in order, and deduplicates replay by cursor. The persisted `events` table covers updates, tombstones and reactions across process restarts. Multiple events for a single message in one replay page collapse to the latest authoritative projection for that message. Missing nonzero channel cursors or revoked access trigger a fresh authorized history load. Workspace, inbox, presence and voice state use fresh authorized snapshots after reconnect. Notifications and the short-lived signal mailbox each use their own cursors.

Typing is connection-scoped in memory. It expires after five seconds or when the last typing connection leaves the channel. Settings retain their existing online, idle, do-not-disturb and invisible states. Hidden tabs become idle when all of that account's active connections are hidden. Presence waits five seconds after the last device disconnects. A connected browser can maintain an existing call through a short signalling interruption. The Worker keeps a 45-second voice lease renewed by the gateway and retains signalling messages for 30 seconds. Longer outages can require ICE renegotiation. Live media and existing quality settings stay in the WebRTC path.

## Operational scope

Run one active RaRRcord gateway against this volume. All mutations need to pass through that gateway for timely live updates. The browser protocol and database cursors are independent of the in-process registry. A future multi-instance deployment would need a shared commit notification and presence transport, safe database concurrency, and cross-instance routing for RTC targeting. Write latency, SQLite contention, and fan-out are still workload-dependent. Idle active sockets perform low-rate session renewal checks, and voice sockets renew the room lease. The Worker continues to authorize live projections at delivery time.

The migration adds `client_message_id` to messages, `kind` to existing events, and a staging table for file references. Every migration is additive. Old versions can still use the existing columns and legacy endpoints. Existing IDs, attachments, moderation data and sessions remain in place. The legacy UI currently supports large files as HTTP downloads and image or video previews. Oversized text files use the attachment download flow.

See [protocol.md](protocol.md), [deployment.md](deployment.md), [security.md](security.md), and [benchmarks.md](benchmarks.md).
