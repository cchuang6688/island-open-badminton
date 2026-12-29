import './styles.css';
import { BadmintonGame, GameUIState } from './game/BadmintonGame';
import { GameUI } from './ui/GameUI';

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
