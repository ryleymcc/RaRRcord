# WebSocket benchmark report

The PowerShell workspace ran Node v25.7.0 on Windows with an isolated loopback gateway, a Wrangler Worker, and fresh temporary SQLite and attachment state. The 10-connection comparison used the same application and database schema, once with its HTTP compatibility transport at the original 1.5-second polling interval and once with WebSockets. Each run submitted eight messages across two equally sized channels. Each measurement starts when the sender submits a message and ends when an intended client sees the committed row. The harness counted every expected delivery, checked the database commit count, and checked for duplicates and cross-channel deliveries.

| Transport | Clients | Ack P95 | Delivery median | Delivery P95 | Delivery P99 | Max | Delivered | Chat polls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| HTTP polling | 10 | 97.84 ms | 1174.83 ms | 1577.26 ms | 1581.15 ms | 1581.15 ms | 40/40 | 20 |
| WebSocket | 10 | 35.77 ms | 102.49 ms | 112.93 ms | 112.94 ms | 112.94 ms | 40/40 | 0 |
| WebSocket | 25 | 102.16 ms | 188.73 ms | 244.08 ms | 244.63 ms | 244.65 ms | 100/100 | 0 |
| WebSocket | 50 | 310.85 ms | 458.99 ms | 924.02 ms | 926.34 ms | 926.37 ms | 200/200 | 0 |
| WebSocket | 100 | 569.87 ms | 717.84 ms | 1410.97 ms | 1584.48 ms | 1586.67 ms | 400/400 | 0 |
| WebSocket | 250 | 1258.07 ms | 1415.62 ms | 3650.88 ms | 3865.91 ms | 3868.02 ms | 1000/1000 | 0 |
| WebSocket | 500 | 2607.84 ms | 2805.71 ms | 7618.43 ms | 7778.91 ms | 8116.92 ms | 2000/2000 | 0 |

In a separate slow-consumer run, one client paused while the other nine drove 40 messages carrying 7,600-character bodies. The run delivered 200 of 200 messages with zero duplicates and an 822.01 ms delivery P95. The unit suite also checks the configured disconnection and drop thresholds. The [raw reports](benchmarks-results.json) include per-run counters and gateway diagnostics.

These are short local runs. The 500-client run had zero lost or duplicate deliveries, with a 7.62-second P95 while the Docker build was also active on the host. Larger groups increase fan-out reads because each subscriber gets a fresh authorization check and user-specific reaction state. VPS hardware, reverse-proxy latency, connection churn and sustained traffic can change these results. Gateway metrics cover the Node process. Measure workerd and SQLite resource use separately when sizing the live container.

Run a short comparison with `npm run build` followed by `npm run benchmark:realtime -- --clients=10 --rounds=8`. The harness accepts 10, 25, 50, 100, 250 and 500 users and valid custom counts up to 1,000. Choose `--workload=chat`, `fanout`, `reconnect`, `idle`, `typing`, `slow`, `rtc`, or `sustained`. Adjust `--rounds`, `--interval`, `--idle`, `--deadline`, and `--p95` for longer sampling or shared runner conditions. Only loopback with a new temporary database is used. CI keeps the JSON and Markdown results alongside the Playwright artifact.
