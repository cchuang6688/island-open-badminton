# ISLAND OPEN signalling server

Matchmaking (6-character room codes, 2 players per room) and WebRTC signalling for online play, over a
WebSocket at `/ws`. No dependencies (Node 20+). Game data never passes through it: after the two browsers have
exchanged connection details they talk peer-to-peer.

```bash
ALLOWED_ORIGINS=http://localhost:8080 PORT=8787 node signal/server.mjs
```

| env | meaning |
|---|---|
| `PORT` | port (Render sets it) |
| `ALLOWED_ORIGINS` | comma-separated page origins that may open the WebSocket; `localhost` allows `http://localhost:*` and `http://127.0.0.1:*`; empty = any |
| `WS_PING_MS`, `WS_ROOM_IDLE_MS`, `WS_CREATE_LIMIT`, `WS_QUIET` | tuning / tests |

`GET /healthz` returns `{ ok, rooms, clients }` with CORS for allowed origins; the game calls it to wake a
sleeping free instance before opening the WebSocket.

## Render (game stays on Cloud Run)
1. In Render: **New > Blueprint**, pick this GitHub repository and the branch that has `render.yaml`
   (`online-multiplayer` until it is merged). Render creates the web service `island-open-signal` from
   `render.yaml` (root directory `signal/`, free plan, no build step, health check `/healthz`).
2. Check `ALLOWED_ORIGINS` in the service's environment: it must contain the game's origin,
   `https://island-open-badminton-15336101658.asia-east1.run.app`.
3. On the Cloud Run service set the environment variable `SIGNAL_URL=https://<your-service>.onrender.com`
   (and optionally `SIGNAL=off` to switch off the game server's own `/ws`). The page reads it from
   `/island-config.json`, so no rebuild is needed for a URL change.

Free instances sleep after 15 minutes without traffic and take about a minute to wake; the lobby shows
"喚醒配對伺服器中…" and keeps retrying for up to 100 s. `?signal=wss://host/ws` on the page overrides everything.
