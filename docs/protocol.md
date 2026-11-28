# RaRRcord WebSocket protocol v1

Connect to same-origin `/ws` with `Sec-WebSocket-Protocol: rarrcord.v1`. The gateway validates the allowed application origin and both RaRRcord session cookies before accepting the connection. Text frames use JSON. The maximum incoming payload is 48 KiB, including the envelope. Protocol versions and incoming event types and fields are checked at runtime. The TypeScript payload types and validators live in `lib/realtime-protocol.ts` and `lib/realtime-validation.ts`.

A client frame carries `version: 1`, an event `type`, a random UUID `requestId`, and a `payload` object. Server frames carry `version`, `type`, an `eventId`, a server `timestamp` in Unix milliseconds, a `payload`, and `requestId` when replying. Channel IDs are at most 64 ASCII letters, digits, underscores or hyphens. Message IDs and cursors are safe JavaScript integers. Peer IDs and client message IDs are UUIDs.

| Client event | Payload | Permissions and response |
|---|---|---|
| `connection.resume` | `{subscriptions: [{channel, cursor}], notices, voice?}`. Voice is `{channel, peer, cursor}`. Notices starts at `"latest"` or a previous cursor. | Once per socket after `connection.ready`. Each subscription and mailbox is validated. Expect `connection.resumed` after initial catch-up. |
| `connection.ping` | `{}` | Approved session. Returns `connection.pong` with gateway diagnostics. |
| `channel.subscribe`, `channel.unsubscribe` | `{channel, cursor}` or `{channel}` | At most eight authorized subscriptions. Returns `channel.subscribed`, `channel.unsubscribed`, or a resync signal. |
| `message.create` | `{channel, clientMessageId, text, reply?, attachment?}`. Text up to 8,000 characters. | Must be allowed to post. Optional attachment is a staged key for the same account and channel. Returns `message.ack {clientMessageId, id, created}` after commit and has the same result when retried with the original ID. |
| `message.update`, `message.delete`, `message.pin`, `message.report`, `message.read` | `{channel, id}` with `text` for updates or `reason` for reports | Worker checks ownership and moderation rules. Read markers belong to the session account. Returns `ack`. |
| `reaction.add`, `reaction.remove` | `{channel, id, emoji}` | Accessible message and posting permission. Returns `ack`. |
| `typing.start`, `typing.stop` | `{channel}` | Authorized subscription and permission to post. Throttled and expires automatically. |
| `presence.update` | `{idle}` | Sets this connection's idle flag. Custom status remains an HTTP profile setting. |
| `voice.join`, `voice.leave`, `voice.media`, `voice.sync` | `{channel, peer}` with `cam` and `screen` for media state or `cursor` for sync | Voice room access, current peer ownership or eligibility to join. |
| `rtc.offer`, `rtc.answer` | `{channel, peer, target, value: {type, sdp}}` | Active, authorized peers in the same room. SDP up to 36,000 characters. |
| `rtc.ice_candidate` | `{channel, peer, target, values}` | Same authorization as SDP. At most 64 validated ICE dictionaries per event and subject to the frame size limit. |
| `rtc.control` | `{channel, peer, target, data}` | Same authorization. Validated media subscriptions and track labels. |

`message.created`, `message.updated`, `message.deleted`, and `reaction.updated` carry `{channel, cursor, message}`. Each persistent event ID is `chat/<cursor>`. Deletions carry a tombstone, so clients remove rows and clear replies to deleted content. For older rows without an event kind, the projection comes through as an update or deletion. `typing.updated` sends up to 12 names on the subscribed channel. `presence.updated` only includes visible members. `activity.updated` and `inbox.updated` replace the viewer's unread counters and DM snapshots. `notifications.updated` contains mentions and replies using its separate message cursor.

`workspace.updated`, `channel.created`, `channel.updated`, `channel.deleted`, `server.updated`, `member.updated`, `member.removed`, `permissions.updated`, and `moderation.updated` carry no identifying payload. Fetch the workspace to apply authoritative state changes. `voice.state` contains an authorized room roster or one mailbox item, with the processed mailbox cursor. It also conveys voice moves, departures and recoverable lease expiry.

Chat projections are replayable, and the browser deduplicates by channel cursor. A replay batch may combine intermediate edits into the latest authoritative projection. Typing state, presence transitions and transport status are replaceable. RTC replays only within the mailbox lifetime. Resubscribe from HTTP history on `connection.resync_required`. Retry automatically only for `message.create` with its original client message ID. A network interruption may leave other writes in an unknown state, so refresh the relevant view before deciding to repeat them.

`error` carries a numeric status and a user-readable message. Invalid envelopes return 400, missing resources or access typically return 404, posting restrictions return 403, and an exhausted rate budget returns 429. An expired or revoked session can produce `connection.error` and close code 4401. Close codes include 1009 for oversize, 1012 for service restart, 1013 for temporary unavailability, and 4429 for a connection flooding the server.
