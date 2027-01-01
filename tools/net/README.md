# tools/net: tests for the online layer (src/net, server.mjs /ws)

Node 22 or newer, no npm packages needed except for the browser self-test (esbuild, which comes with vite).

```sh
# unit / integration tests (signalling server, loopback transport, clock sync, RtcTransport logic)
node --test tools/net/*.test.mjs

# WebRTC in headless Chromium: in-page pair, end to end through server.mjs, relay-without-TURN failure
node tools/net/run-rtc-selftest.mjs --chrome /path/to/chromium [--only local|e2e|fail] [--json out.json]
```

| file | what it checks |
| --- | --- |
| `signal-server.test.mjs` | starts `server.mjs` on a free port; `/healthz`; create / join / relay / leave / peer-left; `no_room`, `room_full`, `version_mismatch`, `bad_request`; fragmented frames, 16-bit lengths, >64 KB and other protocol errors; ping frames and dead-socket drop; per-IP create limit (first `X-Forwarded-For` hop); idle room expiry; `SignalClient` |
| `loopback.test.mjs` | `LoopbackTransport`: loss only on `unreliable`, `reliable` complete and in order under 5% loss (head-of-line delay), latency / jitter distribution, determinism with seed + manual clock |
| `clocksync.test.mjs` | `ClockSync` over the loopback transport: RTT 100 ms and 100 ms one-way, ±20 ms jitter, 5% loss, 40 seeds, error < 10 ms from 3 s to 33 s; drift, frame-quantised handling, clock jumps |
| `rtc-logic.test.mjs` | `RtcTransport` / `connectRtc` with a fake `RTCPeerConnection` (candidate queueing, close reasons, stats parsing) |
| `run-rtc-selftest.mjs` | bundles `rtc-selftest-entry.ts` to `tools/net/dist/` (git-ignored) and opens `rtc-selftest.html` in Chromium |

The server reads `WS_PING_MS`, `WS_ROOM_IDLE_MS`, `WS_CREATE_LIMIT` and `WS_QUIET` from the environment so the
tests can use short timings; production uses the defaults (25 s, 10 min, 20 per minute).
