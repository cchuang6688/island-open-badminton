import './styles.css';
import { BadmintonGame, GameUIState } from './game/BadmintonGame';
import { GameUI } from './ui/GameUI';
import { RealismStats } from './debug/RealismStats';
import { MotionRecorder } from './debug/MotionRecorder';
import { StickFigureOverlay } from './debug/StickFigureOverlay';
import { getMotionFlags } from './characters/MotionConfig';
import { startVideoMatch } from './debug/videomatch/VideoMatchMode';
import { setSimSeed } from './engine/Rng';
import { BotController } from './game/BotController';
import { OnlineLobby } from './net/OnlineLobby';

const canvasContainer = document.getElementById('canvas-container')!;
const hudRoot = document.getElementById('hud-root')!;
const menuRoot = document.getElementById('menu-root')!;

let ui: GameUI | null = null;

let lobby: OnlineLobby | null = null;
const game = new BadmintonGame(canvasContainer, (state: GameUIState) => {
  if (ui) ui.render(state);
  lobby?.update(state);
});

ui = new GameUI(hudRoot, menuRoot, game);
// Trigger initial menu render
game.setVenue(game.config.venue);

// Opt-in realism telemetry for measurement: ?stats (optionally &simspeed=8 for fixed-step fast simulation)
const params = new URLSearchParams(window.location.search);
// ?realism=sim switches to measured elite stroke speeds (default 'arcade' keeps smashes defendable)
if (params.get('realism') === 'sim') game.config.realism = 'sim';
if (params.has('stats')) {
  game.stats = new RealismStats();
  game.debugPauseOnHit = params.has('pausehit');
  game.simSpeed = Math.max(1, Math.min(240, Number(params.get('simspeed') ?? '1') || 1));
  (window as unknown as { __island: unknown }).__island = { game, stats: game.stats };
}

// M7 motion measurement (?stats or ?motionlog) + stick-figure replay overlay (?stick[=all], key B)
// ?simhz=240 : fixed sim step of 1/240 s (with simspeed); ?simmanual : the render loop never steps the
// simulation, a driver calls window.__island.game.stepFrame(dt) itself (tools/motion/run-headless.mjs)
if (params.has('simhz')) game.simStepHz = Math.max(30, Math.min(1000, Number(params.get('simhz')) || 60));
if (params.has('simmanual')) game.simSpeed = 0;
const stick = game.enableStickOverlay(StickFigureOverlay.parseMode(params.get('stick')), params.get('sticktrail') !== '0');
if (params.has('stats') || params.has('motionlog')) {
  const rec = new MotionRecorder();
  game.motionRec = rec;
  const w = window as unknown as { __island?: Record<string, unknown> };
  const island = (w.__island ??= { game, stats: game.stats });
  island.stick = stick;
  island.motion = {
    summary: (opts?: Parameters<MotionRecorder['summary']>[0]) => rec.summary(opts),
    exportCSV: (kind?: string, opts?: { download?: boolean }) => rec.exportCSV(kind, opts),
    clear: () => rec.clear(),
    compact: () => rec.compact(),
    flags: () => ({ ...getMotionFlags() }),
    recorder: rec,
  };
  // Combined measurement report: realism stats + compact motion summary (same data the headless runner reads)
  island.report = () => {
    const st = game.stats;
    const sync = st ? st.shots.map((x) => x.swingSyncErr).filter((v): v is number => v != null) : [];
    return {
      flags: { ...getMotionFlags() },
      stats: st
        ? {
            simTime: st.simTime,
            rallies: st.rallies.length,
            shots: st.shots.length,
            swingSyncErrMeanAbsMs: sync.length ? (1000 * sync.reduce((a, v) => a + Math.abs(v), 0)) / sync.length : null,
          }
        : null,
      motion: rec.compact(),
    };
  };
  if (params.has('motionhud')) {
    const hud = document.createElement('div');
    hud.style.cssText =
      'position:fixed;left:6px;bottom:6px;z-index:9999;font:11px/1.35 monospace;color:#0fd;background:rgba(0,0,0,.6);padding:4px 6px;pointer-events:none;max-width:96vw;white-space:pre-wrap';
    document.body.appendChild(hud);
    setInterval(() => (hud.textContent = rec.compact()), 1000);
  }
}

// Online play Phase 0 / 1 test switches:
//  ?simseed=N      seeded simulation random stream (same seed = same match whatever the renderer does)
//  ?fixedstep      fixed 60 Hz steps with an accumulator (the online host runs this way)
//  ?cosmetichitstop  hit-stop slows only the camera, never the simulation
//  ?side=far       play from the far half (camera, aim and keys mirrored) against the AI
//  ?bot[=seed]     a scripted test player drives the local slot through the human code path
if (params.has('renderevery')) game.renderEvery = Math.max(0, Math.floor(Number(params.get('renderevery')) || 0));
if (params.has('simseed')) setSimSeed(Number(params.get('simseed')));
if (params.has('fixedstep')) game.fixedStep60 = true;
if (params.has('cosmetichitstop')) game.cosmeticHitStop = true;
if (params.get('side') === 'far') game.setLocalSide('far');
if (params.has('bot')) {
  const bot = new BotController(() => game.getSimTime(), Number(params.get('bot')) || 7);
  bot.missRate = Math.max(0, Math.min(1, Number(params.get('botmiss') ?? '0') || 0));
  if (params.has('botlead')) bot.pressLead = Math.max(0.05, Math.min(0.6, Number(params.get('botlead')) || 0.35));
  game.setLocalControllerOverride(bot);
  (window as unknown as { __bot?: BotController }).__bot = bot;
}

// Online play (WebRTC, host-authoritative singles): lobby panel on the title menu; ?host / ?join=CODE for tests
if (!params.has('videomatch') && !params.has('nolobby')) {
  lobby = new OnlineLobby(game);
  const w = window as unknown as { __online?: unknown; __island?: Record<string, unknown> };
  w.__online = { lobby, game };
  if (!w.__island) w.__island = { game };
}

// Video-match mode (?videomatch, key V): line the game camera up with a real match video (src/debug/videomatch)
if (params.has('videomatch')) startVideoMatch(game);
