import './styles.css';
import { BadmintonGame, GameUIState } from './game/BadmintonGame';
import { GameUI } from './ui/GameUI';
import { RealismStats } from './debug/RealismStats';

const canvasContainer = document.getElementById('canvas-container')!;
const hudRoot = document.getElementById('hud-root')!;
const menuRoot = document.getElementById('menu-root')!;

let ui: GameUI | null = null;

const game = new BadmintonGame(canvasContainer, (state: GameUIState) => {
  if (ui) ui.render(state);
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
