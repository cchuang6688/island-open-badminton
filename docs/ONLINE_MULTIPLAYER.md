# Online multiplayer (WebRTC, host-authoritative singles)

Status: Phases 0-3 of the online plan, plus the first Phase 4 piece (guest presses carry the contact chosen
on screen; the host swings there, or rewinds only the shuttle for presses up to 150 ms late). Singles only; doubles, reconnect, change of ends and cheating checks
are later phases. ICE servers come from the signalling server's `GET /ice` (STUN, plus short-lived TURN
credentials when `CF_TURN_KEY_ID`/`CF_TURN_KEY_API_TOKEN` or `TURN_URLS`/`TURN_USERNAME`/`TURN_CREDENTIAL`
are set, see signal/README.md). Without TURN, players that can't reach each other directly (carrier NAT on
mobile data, some Wi-Fi) can't connect; the lobby then shows a diagnosis line (candidate types found on each
side, whether a relay was offered, ICE state, STUN/TURN errors).

## How it works
- The player who creates a room is the **host** and stays on the near half. The host's browser runs the whole
  match at a fixed 60 Hz with a seeded random stream; the joining player (**guest**, far half) is driven by a
  `RemoteController` fed by the guest's input messages.
- The guest never simulates rallies. It shows the host's world 70 ms in the past: player poses from 30 Hz
  snapshots (interpolated), and the shuttle re-simulated locally with the same `ShuttlePhysics` from each launch
  event, in the host's own 1/60 s steps (deterministic, so the paths agree to about a millimetre).
- `server.mjs` serves the game and, on `/ws`, a dependency-free WebSocket signalling server (6-character room
  codes, 2 players per room; code in `signal/signal-core.mjs`). In production the signalling server can run on
  its own (`signal/server.mjs`, e.g. on Render via `render.yaml`, see `signal/README.md`); the page finds it
  through `/island-config.json` (`SIGNAL_URL` on the game server), then build-time `VITE_SIGNAL_URL`, then same
  origin `/ws`. Game data then flows peer-to-peer over two RTCDataChannels: reliable/ordered for
  presses and events, unordered/no-retransmit for snapshots and input state.

## Try it locally
```bash
npm install && npm run build && npm start      # http://localhost:8080
```
Open two tabs (or a phone on the same Wi-Fi at http://<your-LAN-IP>:8080). Tab 1: **建立房間** on the title menu,
note the code. Tab 2: type the code, **加入**. The match starts with tab 1's menu settings.

URL switches (tests / debugging):
| switch | effect |
|---|---|
| `?host`, `?join=CODE` | create / join at once |
| `?signal=ws://host:port/ws` | other signalling server (overrides `/island-config.json`) |
| `?nocontact` | guest presses without the chosen contact (Phase 3 behaviour) |
| `?stun=none`, `?stun=stun:...`, `?turn=turn:..&turnuser=..&turncred=..`, `?relay=1` | ICE configuration (overrides `/ice`) |
| `?netsim=latencyMs,jitterMs,lossPct` | simulated network on what this side sends |
| `?side=far` | offline: play the far half against the AI |
| `?simseed=N`, `?fixedstep`, `?cosmetichitstop` | Phase 0 switches (the online host turns these on) |
| `?bot[=seed]`, `?botmiss=0.1` | scripted test player drives this browser's player |
| `?renderevery=N` | draw every Nth frame (0 = never), for headless tests |

## Tests
- `node --test tools/net/*.test.mjs` — signalling server, simulated transport, clock sync, RTC logic (no deps).
- `node tools/net/run-rtc-selftest.mjs --chrome <chromium>` — real WebRTC in headless Chromium.
- `node tools/online/side-test.mjs --url file:///abs/dist/index.html` — the test bot from the near and far half.
- `node tools/online/duel-test.mjs --seconds 90 --netsim 60,10,2 [--split 1] [--botlead 0.12]` — two headless
  Chromium processes over server.mjs (or, with `--split`, the standalone signal server cross-origin) + WebRTC;
  prints score agreement, accepted shots, host rewind counters and the guest-vs-host shuttle path error.
- `node --test tools/net/signal-standalone.test.mjs` — standalone server: CORS, origin check, runtime config.
- `node tools/motion/run-headless.mjs ...` — single-player AI-vs-AI results must stay as on main.
