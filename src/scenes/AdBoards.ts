import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { VenueId } from '../types';

/**
 * Courtside LED perimeter advertising boards.
 *
 * All sponsors below are invented for the game: names and logo marks are drawn procedurally on
 * canvas, none of them refer to real brands.
 *
 * Perf model (per venue):
 * - one canvas atlas (vertical strip of sponsor tiles) + one long ticker canvas, drawn once
 * - all boards merged into a handful of BufferGeometries -> ~3 draw calls for the whole ring
 * - animation only moves texture offsets / material colours (no per-frame canvas redraws)
 */

type LogoKind =
  | 'wing'
  | 'shuttle'
  | 'bolt'
  | 'wave'
  | 'moon'
  | 'hex'
  | 'aperture'
  | 'bowl'
  | 'star'
  | 'flower'
  | 'sun'
  | 'gull'
  | 'cup'
  | 'pearl'
  | 'leaf'
  | 'wheel'
  | 'book'
  | 'pencil'
  | 'bottle'
  | 'spoon'
  | 'crest'
  | 'road'
  | 'clock'
  | 'bubbles'
  | 'cloud';

interface SponsorSpec {
  /** Latin wordmark */
  name: string;
  /** Japanese line / tagline */
  sub?: string;
  bg: [string, string];
  fg: string;
  accent: string;
  logo: LogoKind;
  layout?: 'left' | 'center' | 'split';
  italic?: boolean;
  pattern?: 'stripes' | 'dots' | 'rays' | 'none';
}

export interface BoardPlacement {
  x: number;
  z: number;
  /** Rotation about Y; a board with rotY = 0 faces +Z */
  rotY: number;
  width: number;
}

interface ThemeSpec {
  sponsors: SponsorSpec[];
  /** Face colour multiplier (LEDs are unlit, so this is their brightness) */
  brightness: number;
  /** false = bypass ACES so LED colours stay punchy / slightly over-bright */
  toneMapped: boolean;
  /** Additive halo strip above the boards (0 = off) */
  halo: number;
  /** Additive light spill on the floor in front of the boards (0 = off) */
  spill: number;
  glowTint: number;
  housing: number;
  tickerBg: string;
}

const FONT = '"Inter", "Noto Sans JP", "Hiragino Sans", "Yu Gothic", system-ui, sans-serif';

const TILE_W = 768;
const TILE_H = 208;
const TICKER_H = 112;

const BOARD_H = 0.9;
const BOARD_D = 0.12;
const BOARD_TILT = 0.15; // ~8.6° lean-back like real perimeter LED boards
const FACE_MX = 0.035;
const FACE_MY = 0.055;
const FACE_H = BOARD_H - FACE_MY * 2;

// ---------------------------------------------------------------------------------------------
// Fictional sponsor line-ups per venue theme
// ---------------------------------------------------------------------------------------------

const SORAHANE: SponsorSpec = {
  name: 'SORAHANE AIR',
  sub: '空羽航空 · FLY THE ISLANDS',
  bg: ['#0b2a5b', '#1d4ed8'],
  fg: '#ffffff',
  accent: '#7dd3fc',
  logo: 'wing',
  layout: 'left',
  italic: true,
  pattern: 'stripes',
};
const FEATHER_CORK: SponsorSpec = {
  name: 'FEATHER & CORK',
  sub: 'TOURNAMENT SHUTTLES · 公式球',
  bg: ['#9f1239', '#e11d48'],
  fg: '#ffffff',
  accent: '#fff1f2',
  logo: 'shuttle',
  layout: 'left',
};
const HAYATEX: SponsorSpec = {
  name: 'HAYATEX',
  sub: '疾風スポーツ',
  bg: ['#0b0f19', '#1f2937'],
  fg: '#facc15',
  accent: '#facc15',
  logo: 'bolt',
  layout: 'split',
  italic: true,
  pattern: 'rays',
};
const HIKARIBOX: SponsorSpec = {
  name: 'HIKARIBOX',
  sub: '光箱カメラ · CAPTURE THE RALLY',
  bg: ['#fbbf24', '#f59e0b'],
  fg: '#1c1917',
  accent: '#1c1917',
  logo: 'aperture',
  layout: 'left',
};

const THEMES: Record<VenueId, ThemeSpec> = {
  'japan-open': {
    brightness: 0.94,
    toneMapped: false,
    halo: 0,
    spill: 0.22,
    glowTint: 0xdbeafe,
    housing: 0x151b26,
    tickerBg: '#06080d',
    sponsors: [
      {
        name: 'ISLAND OPEN',
        sub: 'CENTRE COURT · 島嶼公開賽 2026',
        bg: ['#0f3d33', '#1f7f66'],
        fg: '#ffffff',
        accent: '#f8d77a',
        logo: 'crest',
        layout: 'center',
        pattern: 'stripes',
      },
      SORAHANE,
      FEATHER_CORK,
      HAYATEX,
      {
        name: 'SHIOSAI WATER',
        sub: '潮騒の天然水',
        bg: ['#e0f2fe', '#7dd3fc'],
        fg: '#0c4a6e',
        accent: '#0284c7',
        logo: 'wave',
        layout: 'left',
      },
      {
        name: 'MOCHIZUKI TEA',
        sub: '望月茶舗',
        bg: ['#14532d', '#3f6212'],
        fg: '#ecfccb',
        accent: '#bef264',
        logo: 'moon',
        layout: 'center',
      },
      {
        name: 'KUMOBASHI DENKI',
        sub: '雲橋電機 · SMART LIVING',
        bg: ['#f8fafc', '#dbe4ef'],
        fg: '#1e3a8a',
        accent: '#2563eb',
        logo: 'hex',
        layout: 'left',
      },
      {
        name: 'AOKAZE MOTORS',
        sub: '青風',
        bg: ['#0e7490', '#164e63'],
        fg: '#ffffff',
        accent: '#a5f3fc',
        logo: 'road',
        layout: 'split',
        italic: true,
      },
      HIKARIBOX,
      {
        name: 'NEKOMARU NOODLES',
        sub: 'ねこまる麺',
        bg: ['#fff7ed', '#fed7aa'],
        fg: '#9a3412',
        accent: '#ea580c',
        logo: 'bowl',
        layout: 'center',
        pattern: 'dots',
      },
    ],
  },
  'finals-night': {
    brightness: 1.08,
    toneMapped: false,
    halo: 0.26,
    spill: 0.42,
    glowTint: 0xfff4f8,
    housing: 0x0b0f17,
    tickerBg: '#05030a',
    sponsors: [
      {
        name: 'FINALS NIGHT',
        sub: 'ISLAND OPEN · 決勝の夜',
        bg: ['#1a0b1f', '#4c0519'],
        fg: '#fde68a',
        accent: '#e11d48',
        logo: 'star',
        layout: 'center',
        pattern: 'rays',
      },
      {
        name: 'GINGA TIMEPIECES',
        sub: '銀河時計',
        bg: ['#0b1020', '#1e1b4b'],
        fg: '#e0e7ff',
        accent: '#c7d2fe',
        logo: 'clock',
        layout: 'left',
        pattern: 'dots',
      },
      {
        name: 'YOZORA ENERGY',
        sub: '夜空エナジー',
        bg: ['#03200f', '#14532d'],
        fg: '#a3e635',
        accent: '#a3e635',
        logo: 'bolt',
        layout: 'split',
        italic: true,
      },
      {
        name: 'KINPAKU SPARKLING',
        sub: '金箔スパークリング',
        bg: ['#2b1d04', '#a16207'],
        fg: '#fef3c7',
        accent: '#fde047',
        logo: 'bubbles',
        layout: 'center',
      },
      { ...SORAHANE, bg: ['#050c24', '#1e3a8a'] },
      HAYATEX,
      FEATHER_CORK,
      {
        name: 'HOSHIMICHI MOTORS',
        sub: '星路',
        bg: ['#111827', '#7f1d1d'],
        fg: '#ffffff',
        accent: '#f87171',
        logo: 'road',
        layout: 'split',
        italic: true,
      },
      HIKARIBOX,
      {
        name: 'ISLAND OPEN',
        sub: 'CHAMPIONSHIP FINAL · 決勝',
        bg: ['#0f3d33', '#166552'],
        fg: '#ffffff',
        accent: '#f8d77a',
        logo: 'crest',
        layout: 'center',
        pattern: 'stripes',
      },
    ],
  },
  'school-gym': {
    brightness: 0.86,
    toneMapped: true,
    halo: 0,
    spill: 0,
    glowTint: 0xffedd5,
    housing: 0x2a2f38,
    tickerBg: '#0a0806',
    sponsors: [
      {
        name: 'SUNSET HIGH',
        sub: '夕陽高校バドミントン部',
        bg: ['#7c2d12', '#c2410c'],
        fg: '#fff7ed',
        accent: '#fdba74',
        logo: 'crest',
        layout: 'center',
        pattern: 'stripes',
      },
      {
        name: 'RAMEN TONTON',
        sub: 'らーめん とんとん',
        bg: ['#fef3c7', '#fde68a'],
        fg: '#7f1d1d',
        accent: '#b91c1c',
        logo: 'bowl',
        layout: 'left',
      },
      {
        name: 'KOBAYASHI SPORTS',
        sub: '小林スポーツ店',
        bg: ['#1e3a8a', '#1d4ed8'],
        fg: '#ffffff',
        accent: '#fde047',
        logo: 'shuttle',
        layout: 'left',
        italic: true,
      },
      {
        name: 'MIDORI BAKERY',
        sub: 'みどりパン工房',
        bg: ['#ecfccb', '#bbf7d0'],
        fg: '#166534',
        accent: '#16a34a',
        logo: 'leaf',
        layout: 'center',
        pattern: 'dots',
      },
      {
        name: 'HARAPPA MILK',
        sub: 'はらっぱ牛乳',
        bg: ['#f0f9ff', '#ffffff'],
        fg: '#1d4ed8',
        accent: '#60a5fa',
        logo: 'bottle',
        layout: 'left',
      },
      {
        name: 'YUUHI JUKU',
        sub: '夕日進学塾',
        bg: ['#312e81', '#4338ca'],
        fg: '#fef9c3',
        accent: '#facc15',
        logo: 'pencil',
        layout: 'split',
      },
      {
        name: 'TANUKI BOOKS',
        sub: 'たぬき書店',
        bg: ['#78350f', '#92400e'],
        fg: '#fef3c7',
        accent: '#fcd34d',
        logo: 'book',
        layout: 'left',
      },
      {
        name: 'SAKAMICHI CYCLE',
        sub: '坂道サイクル',
        bg: ['#0f766e', '#115e59'],
        fg: '#f0fdfa',
        accent: '#5eead4',
        logo: 'wheel',
        layout: 'left',
        italic: true,
      },
      {
        name: 'KOMORI CURRY',
        sub: '小森カレー',
        bg: ['#b45309', '#d97706'],
        fg: '#fffbeb',
        accent: '#fef3c7',
        logo: 'spoon',
        layout: 'center',
      },
      {
        name: 'GANBARE!',
        sub: '一球入魂 · 全国大会へ',
        bg: ['#991b1b', '#dc2626'],
        fg: '#ffffff',
        accent: '#fde047',
        logo: 'star',
        layout: 'center',
        pattern: 'rays',
      },
    ],
  },
  'sakura-seaside': {
    brightness: 1.0,
    toneMapped: true,
    halo: 0,
    spill: 0,
    glowTint: 0xffffff,
    housing: 0xe2e8f0,
    tickerBg: '#0b1324',
    sponsors: [
      {
        name: 'SAKURA OPEN',
        sub: '桜海風オープン',
        bg: ['#fdf2f8', '#fbcfe8'],
        fg: '#9d174d',
        accent: '#ec4899',
        logo: 'flower',
        layout: 'center',
        pattern: 'dots',
      },
      {
        name: 'HANAMI SODA',
        sub: '花見ソーダ',
        bg: ['#db2777', '#f472b6'],
        fg: '#ffffff',
        accent: '#ffffff',
        logo: 'bubbles',
        layout: 'left',
        italic: true,
      },
      {
        name: 'UMIBE SURF CO.',
        sub: '海辺サーフ',
        bg: ['#0369a1', '#0ea5e9'],
        fg: '#ffffff',
        accent: '#fde68a',
        logo: 'wave',
        layout: 'split',
        pattern: 'stripes',
      },
      {
        name: 'KOHAKU UV',
        sub: '琥珀サンスクリーン SPF50',
        bg: ['#fff7ed', '#fdba74'],
        fg: '#9a3412',
        accent: '#f97316',
        logo: 'sun',
        layout: 'left',
        pattern: 'rays',
      },
      {
        name: 'KAMOMARU FERRY',
        sub: 'かもまるフェリー',
        bg: ['#1e3a8a', '#2563eb'],
        fg: '#ffffff',
        accent: '#bae6fd',
        logo: 'gull',
        layout: 'left',
      },
      {
        name: 'MOMOKUMO ICE',
        sub: 'ももくもアイス',
        bg: ['#fce7f3', '#e0f2fe'],
        fg: '#be185d',
        accent: '#ec4899',
        logo: 'cloud',
        layout: 'center',
      },
      {
        name: 'NAMIOTO CAFE',
        sub: '波音カフェ',
        bg: ['#422006', '#713f12'],
        fg: '#fef3c7',
        accent: '#fcd34d',
        logo: 'cup',
        layout: 'left',
      },
      {
        name: 'UMITAMA PEARL',
        sub: '海玉真珠',
        bg: ['#f8fafc', '#e0e7ff'],
        fg: '#312e81',
        accent: '#a5b4fc',
        logo: 'pearl',
        layout: 'split',
      },
      {
        name: 'HARUIRO TEA',
        sub: '春色茶',
        bg: ['#365314', '#4d7c0f'],
        fg: '#fdf2f8',
        accent: '#f9a8d4',
        logo: 'leaf',
        layout: 'center',
      },
      HAYATEX,
    ],
  },
};

// ---------------------------------------------------------------------------------------------
// Canvas drawing helpers
// ---------------------------------------------------------------------------------------------

function setFont(ctx: CanvasRenderingContext2D, size: number, italic = false, weight = 900): void {
  ctx.font = `${italic ? 'italic ' : ''}${weight} ${Math.round(size)}px ${FONT}`;
}

/** Set the largest font <= size that fits text into maxW; returns the measured width */
function fitText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxW: number,
  size: number,
  italic = false,
  weight = 900
): number {
  setFont(ctx, size, italic, weight);
  let w = ctx.measureText(text).width;
  if (w > maxW) {
    setFont(ctx, Math.max(10, Math.floor((size * maxW) / w)), italic, weight);
    w = ctx.measureText(text).width;
  }
  return w;
}

function star(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, points = 5): void {
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const rr = i % 2 === 0 ? r : r * 0.45;
    const a = -Math.PI / 2 + (i * Math.PI) / points;
    const px = cx + Math.cos(a) * rr;
    const py = cy + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

/** Draws a simple invented logo mark inside a circle of radius r centred at (cx, cy). */
function drawLogo(
  ctx: CanvasRenderingContext2D,
  kind: LogoKind,
  cx: number,
  cy: number,
  r: number,
  mark: string,
  badge: string
): void {
  ctx.save();
  // Badge disc
  ctx.fillStyle = badge;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = mark;
  ctx.strokeStyle = mark;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const s = r / 50; // logo designed on a 100x100 box centred at 0
  ctx.translate(cx, cy);
  ctx.scale(s, s);
  ctx.lineWidth = 7;

  switch (kind) {
    case 'wing':
      for (let i = 0; i < 4; i++) {
        ctx.beginPath();
        ctx.moveTo(-30, 18 - i * 3);
        ctx.quadraticCurveTo(0, -10 - i * 8, 34 - i * 6, -26 + i * 12);
        ctx.lineWidth = 8 - i;
        ctx.stroke();
      }
      break;
    case 'shuttle':
      ctx.beginPath();
      ctx.arc(0, 24, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 5;
      for (let i = -3; i <= 3; i++) {
        ctx.beginPath();
        ctx.moveTo(i * 3, 14);
        ctx.lineTo(i * 9, -30);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(-25, -12);
      ctx.lineTo(25, -12);
      ctx.stroke();
      break;
    case 'bolt':
      ctx.beginPath();
      ctx.moveTo(8, -38);
      ctx.lineTo(-22, 6);
      ctx.lineTo(-2, 6);
      ctx.lineTo(-10, 38);
      ctx.lineTo(22, -8);
      ctx.lineTo(2, -8);
      ctx.closePath();
      ctx.fill();
      break;
    case 'wave':
      for (let k = 0; k < 3; k++) {
        ctx.beginPath();
        for (let x = -34; x <= 34; x += 2) {
          const y = -14 + k * 16 + Math.sin((x / 34) * Math.PI * 1.5 + k) * 6;
          if (x === -34) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.lineWidth = 7 - k;
        ctx.stroke();
      }
      break;
    case 'moon':
      ctx.beginPath();
      ctx.arc(0, 0, 32, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = badge;
      ctx.beginPath();
      ctx.arc(14, -10, 28, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'hex':
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = Math.PI / 6 + (i * Math.PI) / 3;
        const px = Math.cos(a) * 34;
        const py = Math.sin(a) * 34;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, 9, 0, Math.PI * 2);
      ctx.fill();
      for (const a of [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6]) {
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(Math.cos(a) * 30, Math.sin(a) * 30);
        ctx.lineWidth = 5;
        ctx.stroke();
      }
      break;
    case 'aperture':
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(0, 0, 34, 0, Math.PI * 2);
      ctx.stroke();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 12, Math.sin(a) * 12);
        ctx.lineTo(Math.cos(a + 1.2) * 34, Math.sin(a + 1.2) * 34);
        ctx.stroke();
      }
      break;
    case 'bowl':
      ctx.beginPath();
      ctx.moveTo(-34, 0);
      ctx.lineTo(34, 0);
      ctx.arc(0, 0, 34, 0, Math.PI);
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(8, -6);
      ctx.lineTo(34, -36);
      ctx.moveTo(18, -4);
      ctx.lineTo(42, -28);
      ctx.stroke();
      for (const sx of [-18, -4]) {
        ctx.beginPath();
        ctx.moveTo(sx, -8);
        ctx.quadraticCurveTo(sx - 8, -20, sx, -30);
        ctx.stroke();
      }
      break;
    case 'star':
      star(ctx, 0, 2, 38);
      break;
    case 'flower':
      for (let i = 0; i < 5; i++) {
        const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
        ctx.save();
        ctx.rotate(a);
        ctx.beginPath();
        ctx.ellipse(22, 0, 16, 11, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      ctx.fillStyle = badge;
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'sun':
      ctx.beginPath();
      ctx.arc(0, 0, 17, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 6;
      for (let i = 0; i < 10; i++) {
        const a = (i * Math.PI) / 5;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 25, Math.sin(a) * 25);
        ctx.lineTo(Math.cos(a) * 37, Math.sin(a) * 37);
        ctx.stroke();
      }
      break;
    case 'gull':
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.moveTo(-36, -2);
      ctx.quadraticCurveTo(-18, -24, 0, 4);
      ctx.quadraticCurveTo(18, -24, 36, -2);
      ctx.stroke();
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(-30, 26);
      ctx.quadraticCurveTo(0, 16, 30, 26);
      ctx.stroke();
      break;
    case 'cup':
      ctx.beginPath();
      ctx.moveTo(-26, -4);
      ctx.lineTo(18, -4);
      ctx.lineTo(14, 30);
      ctx.lineTo(-22, 30);
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(22, 10, 9, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
      ctx.lineWidth = 4;
      for (const sx of [-12, 4]) {
        ctx.beginPath();
        ctx.moveTo(sx, -12);
        ctx.quadraticCurveTo(sx - 8, -24, sx, -36);
        ctx.stroke();
      }
      break;
    case 'pearl':
      ctx.beginPath();
      ctx.arc(0, 4, 24, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = badge;
      ctx.beginPath();
      ctx.arc(-8, -4, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(0, 4, 34, Math.PI * 1.1, Math.PI * 1.9);
      ctx.stroke();
      break;
    case 'leaf':
      ctx.beginPath();
      ctx.moveTo(-28, 28);
      ctx.quadraticCurveTo(-30, -26, 30, -30);
      ctx.quadraticCurveTo(28, 26, -28, 28);
      ctx.fill();
      ctx.strokeStyle = badge;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(-24, 24);
      ctx.lineTo(20, -20);
      ctx.stroke();
      break;
    case 'wheel':
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(0, 0, 32, 0, Math.PI * 2);
      ctx.stroke();
      ctx.lineWidth = 3;
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(Math.cos(a) * 32, Math.sin(a) * 32);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(0, 0, 6, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'book':
      ctx.beginPath();
      ctx.moveTo(0, -18);
      ctx.quadraticCurveTo(-18, -28, -36, -22);
      ctx.lineTo(-36, 24);
      ctx.quadraticCurveTo(-18, 18, 0, 28);
      ctx.quadraticCurveTo(18, 18, 36, 24);
      ctx.lineTo(36, -22);
      ctx.quadraticCurveTo(18, -28, 0, -18);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = badge;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(0, -16);
      ctx.lineTo(0, 26);
      ctx.stroke();
      break;
    case 'pencil':
      ctx.save();
      ctx.rotate(-Math.PI / 4);
      ctx.fillRect(-30, -9, 46, 18);
      ctx.beginPath();
      ctx.moveTo(16, -9);
      ctx.lineTo(34, 0);
      ctx.lineTo(16, 9);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = badge;
      ctx.fillRect(-24, -9, 4, 18);
      ctx.restore();
      break;
    case 'bottle':
      ctx.beginPath();
      ctx.moveTo(-8, -36);
      ctx.lineTo(8, -36);
      ctx.lineTo(8, -22);
      ctx.quadraticCurveTo(20, -14, 20, 0);
      ctx.lineTo(20, 34);
      ctx.lineTo(-20, 34);
      ctx.lineTo(-20, 0);
      ctx.quadraticCurveTo(-20, -14, -8, -22);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = badge;
      ctx.fillRect(-20, 4, 40, 12);
      break;
    case 'spoon':
      ctx.save();
      ctx.rotate(-0.6);
      ctx.beginPath();
      ctx.ellipse(0, -16, 14, 20, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillRect(-4, 0, 8, 38);
      ctx.restore();
      for (const [dx, dy] of [
        [20, 4],
        [26, 20],
        [12, 22],
      ]) {
        ctx.beginPath();
        ctx.arc(dx, dy, 5, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    case 'crest':
      ctx.beginPath();
      ctx.moveTo(0, -38);
      ctx.lineTo(32, -26);
      ctx.lineTo(28, 10);
      ctx.quadraticCurveTo(20, 30, 0, 40);
      ctx.quadraticCurveTo(-20, 30, -28, 10);
      ctx.lineTo(-32, -26);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = badge;
      star(ctx, 0, 0, 17);
      break;
    case 'road':
      for (let i = 0; i < 3; i++) {
        ctx.globalAlpha = 1 - i * 0.28;
        ctx.beginPath();
        ctx.moveTo(-30 + i * 20, -28);
        ctx.lineTo(-10 + i * 20, 0);
        ctx.lineTo(-30 + i * 20, 28);
        ctx.lineWidth = 9;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      break;
    case 'clock':
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(0, 0, 32, 0, Math.PI * 2);
      ctx.stroke();
      for (let i = 0; i < 12; i++) {
        const a = (i * Math.PI) / 6;
        ctx.beginPath();
        ctx.arc(Math.cos(a) * 24, Math.sin(a) * 24, i % 3 === 0 ? 3.5 : 2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -18);
      ctx.moveTo(0, 0);
      ctx.lineTo(14, 6);
      ctx.stroke();
      break;
    case 'bubbles':
      ctx.lineWidth = 5;
      for (const [bx, by, br] of [
        [-12, 14, 16],
        [14, -6, 12],
        [-6, -24, 8],
        [20, 22, 7],
      ]) {
        ctx.beginPath();
        ctx.arc(bx, by, br, 0, Math.PI * 2);
        ctx.stroke();
      }
      break;
    case 'cloud':
      for (const [bx, by, br] of [
        [-16, 6, 16],
        [4, -6, 20],
        [22, 8, 14],
      ]) {
        ctx.beginPath();
        ctx.arc(bx, by, br, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillRect(-16, 6, 38, 16);
      break;
  }
  ctx.restore();
}

/** Draws one sponsor panel into the rectangle (0,0)-(W,H) of the current transform. */
function drawSponsorTile(ctx: CanvasRenderingContext2D, W: number, H: number, s: SponsorSpec): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.clip();

  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, s.bg[0]);
  g.addColorStop(1, s.bg[1]);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // Subtle background pattern
  ctx.globalAlpha = 0.09;
  ctx.fillStyle = s.fg;
  ctx.strokeStyle = s.fg;
  if (s.pattern === 'stripes') {
    ctx.lineWidth = 14;
    for (let x = -H; x < W + H; x += 46) {
      ctx.beginPath();
      ctx.moveTo(x, H);
      ctx.lineTo(x + H, 0);
      ctx.stroke();
    }
  } else if (s.pattern === 'dots') {
    for (let y = 14; y < H; y += 26) {
      for (let x = 14 + ((y / 26) % 2) * 13; x < W; x += 26) {
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (s.pattern === 'rays') {
    const ox = W * 0.85;
    const oy = H * 1.4;
    for (let i = 0; i < 18; i++) {
      const a = Math.PI + (i * Math.PI) / 18;
      ctx.beginPath();
      ctx.moveTo(ox, oy);
      ctx.lineTo(ox + Math.cos(a) * W * 1.2, oy + Math.sin(a) * W * 1.2);
      ctx.lineTo(ox + Math.cos(a + 0.07) * W * 1.2, oy + Math.sin(a + 0.07) * W * 1.2);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;

  const layout = s.layout ?? 'left';
  const badgeR = H * 0.3;
  ctx.textBaseline = 'middle';

  if (layout === 'left') {
    const cx = H * 0.52;
    drawLogo(ctx, s.logo, cx, H / 2, badgeR, s.bg[0], s.accent);
    const tx = cx + badgeR + H * 0.18;
    const maxW = W - tx - 26;
    ctx.textAlign = 'left';
    ctx.fillStyle = s.fg;
    if (s.sub) {
      fitText(ctx, s.name, maxW, H * 0.4, s.italic);
      ctx.fillText(s.name, tx, H * 0.4);
      ctx.globalAlpha = 0.9;
      fitText(ctx, s.sub, maxW, H * 0.17, false, 700);
      ctx.fillText(s.sub, tx + 2, H * 0.74);
      ctx.globalAlpha = 1;
    } else {
      fitText(ctx, s.name, maxW, H * 0.5, s.italic);
      ctx.fillText(s.name, tx, H * 0.52);
    }
  } else if (layout === 'center') {
    const nameSize = s.sub ? H * 0.38 : H * 0.48;
    const markW = badgeR * 2 + H * 0.14;
    const nameW = fitText(ctx, s.name, W - markW - 60, nameSize, s.italic);
    const total = markW + nameW;
    const x0 = (W - total) / 2;
    const nameY = s.sub ? H * 0.4 : H * 0.52;
    drawLogo(ctx, s.logo, x0 + badgeR, s.sub ? H * 0.44 : H / 2, badgeR * (s.sub ? 0.9 : 1), s.bg[0], s.accent);
    // Re-apply the fitted font (drawLogo saves/restores, but be explicit)
    fitText(ctx, s.name, W - markW - 60, nameSize, s.italic);
    ctx.textAlign = 'left';
    ctx.fillStyle = s.fg;
    ctx.fillText(s.name, x0 + markW, nameY);
    if (s.sub) {
      ctx.textAlign = 'center';
      ctx.globalAlpha = 0.92;
      fitText(ctx, s.sub, W - 80, H * 0.16, false, 700);
      ctx.fillText(s.sub, W / 2, H * 0.8);
      ctx.globalAlpha = 1;
      ctx.fillStyle = s.accent;
      ctx.fillRect(W * 0.08, H * 0.66, W * 0.84, 3);
    }
  } else {
    // split: wordmark on the left, slanted accent block with the Japanese name on the right
    const blockX = W * 0.66;
    ctx.fillStyle = s.accent;
    ctx.beginPath();
    ctx.moveTo(blockX + H * 0.25, 0);
    ctx.lineTo(W, 0);
    ctx.lineTo(W, H);
    ctx.lineTo(blockX - H * 0.05, H);
    ctx.closePath();
    ctx.fill();
    const cx = H * 0.5;
    drawLogo(ctx, s.logo, cx, H / 2, badgeR, s.bg[0], s.accent);
    const tx = cx + badgeR + H * 0.16;
    ctx.textAlign = 'left';
    ctx.fillStyle = s.fg;
    const nameMaxW = blockX - tx - 20;
    fitText(ctx, s.name, nameMaxW, H * 0.46, s.italic);
    const fittedSize = parseInt(/(\d+)px/.exec(ctx.font)?.[1] ?? '0', 10);
    const words = s.name.split(' ');
    if (fittedSize < H * 0.3 && words.length > 1) {
      // Long wordmark: stack it on two lines instead of shrinking it to nothing
      let half = 1;
      for (let k = 1; k < words.length; k++) {
        const a = words.slice(0, k).join(' ').length;
        const b = words.slice(k).join(' ').length;
        const best = Math.max(words.slice(0, half).join(' ').length, words.slice(half).join(' ').length);
        if (Math.max(a, b) < best) half = k;
      }
      const l1 = words.slice(0, half).join(' ');
      const l2 = words.slice(half).join(' ');
      setFont(ctx, H * 0.34, s.italic);
      const widest = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width);
      if (widest > nameMaxW) setFont(ctx, (H * 0.34 * nameMaxW) / widest, s.italic);
      ctx.fillText(l1, tx, H * 0.33);
      ctx.fillText(l2, tx, H * 0.69);
    } else {
      ctx.fillText(s.name, tx, H * 0.52);
    }
    if (s.sub) {
      ctx.textAlign = 'center';
      ctx.fillStyle = s.bg[0];
      fitText(ctx, s.sub, W - blockX - H * 0.3, H * 0.36, false, 900);
      ctx.fillText(s.sub, (blockX + H * 0.12 + W) / 2, H * 0.53);
    }
  }

  // Glass sheen on the top half
  const sheen = ctx.createLinearGradient(0, 0, 0, H);
  sheen.addColorStop(0, 'rgba(255,255,255,0.14)');
  sheen.addColorStop(0.45, 'rgba(255,255,255,0.03)');
  sheen.addColorStop(0.5, 'rgba(0,0,0,0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 0, W, H);

  ctx.restore();
}

/** LED pixel grid + dark tile border (also stops mipmap bleeding between atlas tiles). */
function applyLedGrid(ctx: CanvasRenderingContext2D, x: number, y: number, W: number, H: number): void {
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.2)';
  for (let yy = 3; yy < H; yy += 4) ctx.fillRect(x, y + yy, W, 1);
  for (let xx = 3; xx < W; xx += 4) ctx.fillRect(x + xx, y, 1, H);
  ctx.strokeStyle = '#05070b';
  ctx.lineWidth = 8;
  ctx.strokeRect(x + 4, y + 4, W - 8, H - 8);
  ctx.restore();
}

function makeCanvasTexture(c: HTMLCanvasElement): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// ---------------------------------------------------------------------------------------------
// Board ring
// ---------------------------------------------------------------------------------------------

type BoardMode = 'varied' | 'sync' | 'ticker';

const HOLD_TIME = 3.8;
const ROLL_TIME = 0.42;
const TICKER_TIME = 9.5;
const TICKER_SPEED = 1.35; // metres per second along the ring
const MODE_FADE = 0.16;

/**
 * A ring of LED perimeter boards. Build with venue placements, add `group` to the scene,
 * call `update(dt)` each frame and `dispose()` when the venue is unloaded.
 */
export class AdBoardRing {
  public readonly group = new THREE.Group();

  private readonly theme: ThemeSpec;
  private readonly tileCount: number;
  private readonly atlasTex: THREE.CanvasTexture;
  private readonly tickerTex: THREE.CanvasTexture;
  private readonly glowTex: THREE.CanvasTexture | null = null;
  private readonly faceMat: THREE.MeshBasicMaterial;
  private readonly tickerMat: THREE.MeshBasicMaterial;
  private readonly housingMat: THREE.MeshStandardMaterial;
  private readonly glowMat: THREE.MeshBasicMaterial | null = null;
  private readonly variedMesh: THREE.Mesh;
  private readonly syncMesh: THREE.Mesh;
  private readonly tickerMesh: THREE.Mesh;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly sponsorColors: THREE.Color[];
  private readonly neutralGlow: THREE.Color;
  private readonly tickerPeriod: number;

  private mode: BoardMode = 'varied';
  private modeTimer = 0;
  private rollsInMode = 0;
  private tileIndex = 0;
  private phaseTimer = 0;
  private rolling = false;
  private fadeTimer = 0;
  private disposed = false;

  constructor(venue: VenueId, placements: BoardPlacement[]) {
    this.theme = THEMES[venue];
    const sponsors = this.theme.sponsors;
    this.tileCount = sponsors.length;
    this.sponsorColors = sponsors.map((s) => new THREE.Color(s.accent).lerp(new THREE.Color(s.bg[1]), 0.5));
    this.neutralGlow = new THREE.Color(this.theme.glowTint);

    // --- Atlas: vertical strip of sponsor tiles (wrapT repeat so the roll can wrap around)
    const atlas = document.createElement('canvas');
    atlas.width = TILE_W;
    atlas.height = TILE_H * this.tileCount;
    const actx = atlas.getContext('2d')!;
    sponsors.forEach((s, i) => {
      actx.save();
      actx.translate(0, i * TILE_H);
      drawSponsorTile(actx, TILE_W, TILE_H, s);
      actx.restore();
      applyLedGrid(actx, 0, i * TILE_H, TILE_W, TILE_H);
    });
    this.atlasTex = makeCanvasTexture(atlas);
    this.atlasTex.wrapS = THREE.ClampToEdgeWrapping;
    this.atlasTex.wrapT = THREE.RepeatWrapping;

    // --- Ticker: one long seamless ribbon of compact sponsor marks
    const { canvas: ticker, width: tickerW } = this.buildTickerCanvas(sponsors);
    this.tickerTex = makeCanvasTexture(ticker);
    this.tickerTex.wrapS = THREE.RepeatWrapping;
    this.tickerTex.wrapT = THREE.ClampToEdgeWrapping;
    this.tickerPeriod = (tickerW / TICKER_H) * FACE_H;

    // --- Materials (shared by every board of the ring)
    this.faceMat = new THREE.MeshBasicMaterial({
      map: this.atlasTex,
      toneMapped: this.theme.toneMapped,
    });
    this.faceMat.color.setScalar(this.theme.brightness);
    this.tickerMat = new THREE.MeshBasicMaterial({
      map: this.tickerTex,
      toneMapped: this.theme.toneMapped,
    });
    this.tickerMat.color.setScalar(this.theme.brightness);
    this.housingMat = new THREE.MeshStandardMaterial({
      color: this.theme.housing,
      roughness: 0.62,
      metalness: 0.18,
    });

    // --- Geometry: merge all boards into a few meshes
    const housingParts: THREE.BufferGeometry[] = [];
    const variedParts: THREE.BufferGeometry[] = [];
    const syncParts: THREE.BufferGeometry[] = [];
    const tickerParts: THREE.BufferGeometry[] = [];
    const glowParts: THREE.BufferGeometry[] = [];
    const wantGlow = this.theme.halo > 0 || this.theme.spill > 0;

    let arc = 0;
    placements.forEach((p, i) => {
      const base = new THREE.Matrix4()
        .makeTranslation(p.x, 0, p.z)
        .multiply(new THREE.Matrix4().makeRotationY(p.rotY));
      const tilted = base.clone().multiply(new THREE.Matrix4().makeRotationX(-BOARD_TILT));
      const faceW = p.width - FACE_MX * 2;

      // Housing box (front face on local z = 0) + two rear braces
      const box = new THREE.BoxGeometry(p.width, BOARD_H, BOARD_D);
      box.translate(0, BOARD_H / 2, -BOARD_D / 2);
      box.applyMatrix4(tilted);
      housingParts.push(box);
      for (const bx of [-p.width * 0.36, p.width * 0.36]) {
        const brace = new THREE.BoxGeometry(0.05, BOARD_H * 0.62, 0.05);
        brace.rotateX(0.55);
        brace.translate(bx, BOARD_H * 0.3, -BOARD_D - 0.16);
        brace.applyMatrix4(base);
        housingParts.push(brace);
      }

      // LED faces: varied tile per board / all boards in sync / continuous ticker
      const tileVaried = (i * 3) % this.tileCount;
      variedParts.push(this.makeFace(faceW, tilted, tileVaried));
      syncParts.push(this.makeFace(faceW, tilted, 0));
      tickerParts.push(this.makeTickerFace(faceW, tilted, arc));
      arc += p.width;

      if (wantGlow) {
        if (this.theme.halo > 0) {
          // Soft glow strip rising from the board's top edge
          const halo = new THREE.PlaneGeometry(p.width + 0.1, 0.42);
          halo.translate(0, BOARD_H + 0.21, -BOARD_D * 0.5);
          halo.applyMatrix4(tilted);
          glowParts.push(this.tint(halo, this.theme.halo));
        }
        if (this.theme.spill > 0) {
          // Light spill on the floor in front of the board (v = 0 at the board)
          const spill = new THREE.PlaneGeometry(p.width + 0.2, 1.05);
          spill.rotateX(-Math.PI / 2);
          const uv = spill.getAttribute('uv') as THREE.BufferAttribute;
          for (let k = 0; k < uv.count; k++) uv.setY(k, 1 - uv.getY(k));
          spill.translate(0, 0.009, 0.54);
          spill.applyMatrix4(base);
          glowParts.push(this.tint(spill, this.theme.spill));
        }
      }
    });

    const housingGeo = this.track(mergeGeometries(housingParts));
    const housing = new THREE.Mesh(housingGeo, this.housingMat);
    housing.castShadow = true;
    housing.receiveShadow = true;
    this.group.add(housing);

    this.variedMesh = new THREE.Mesh(this.track(mergeGeometries(variedParts)), this.faceMat);
    this.syncMesh = new THREE.Mesh(this.track(mergeGeometries(syncParts)), this.faceMat);
    this.tickerMesh = new THREE.Mesh(this.track(mergeGeometries(tickerParts)), this.tickerMat);
    this.syncMesh.visible = false;
    this.tickerMesh.visible = false;
    this.group.add(this.variedMesh, this.syncMesh, this.tickerMesh);

    [...housingParts, ...variedParts, ...syncParts, ...tickerParts].forEach((g) => g.dispose());

    if (wantGlow && glowParts.length > 0) {
      this.glowTex = this.buildGlowTexture();
      this.glowMat = new THREE.MeshBasicMaterial({
        map: this.glowTex,
        color: this.neutralGlow.clone(),
        vertexColors: true,
        transparent: true,
        opacity: 1,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const glowGeo = this.track(mergeGeometries(glowParts));
      glowParts.forEach((g) => g.dispose());
      const glow = new THREE.Mesh(glowGeo, this.glowMat);
      glow.renderOrder = 2;
      this.group.add(glow);
    }

    this.applyOffset(0);
  }

  /** Bake a per-part glow strength into vertex colours so halo + spill share one material. */
  private tint(g: THREE.BufferGeometry, strength: number): THREE.BufferGeometry {
    const n = g.getAttribute('position').count;
    const col = new Float32Array(n * 3).fill(strength);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return g;
  }

  private track(g: THREE.BufferGeometry): THREE.BufferGeometry {
    this.geometries.push(g);
    return g;
  }

  /** Face quad whose V range maps onto atlas tile `tile` (tile 0 = top of the canvas). */
  private makeFace(faceW: number, m: THREE.Matrix4, tile: number): THREE.BufferGeometry {
    const geo = new THREE.PlaneGeometry(faceW, FACE_H);
    const n = this.tileCount;
    const v0 = 1 - (tile + 1) / n;
    const v1 = 1 - tile / n;
    const inset = 0.004 / n;
    const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
    for (let k = 0; k < uv.count; k++) {
      const u = uv.getX(k);
      const v = uv.getY(k);
      uv.setXY(k, 0.003 + u * 0.994, v0 + inset + v * (v1 - v0 - inset * 2));
    }
    geo.translate(0, BOARD_H / 2, 0.004);
    geo.applyMatrix4(m);
    return geo;
  }

  /** Face quad mapped onto the ticker ribbon by arc length so text flows board to board. */
  private makeTickerFace(faceW: number, m: THREE.Matrix4, arcStart: number): THREE.BufferGeometry {
    const geo = new THREE.PlaneGeometry(faceW, FACE_H);
    const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
    for (let k = 0; k < uv.count; k++) {
      const u = uv.getX(k);
      uv.setX(k, (arcStart + FACE_MX + u * faceW) / this.tickerPeriod);
    }
    geo.translate(0, BOARD_H / 2, 0.004);
    geo.applyMatrix4(m);
    return geo;
  }

  private buildTickerCanvas(sponsors: SponsorSpec[]): { canvas: HTMLCanvasElement; width: number } {
    const H = TICKER_H;
    const measure = document.createElement('canvas').getContext('2d')!;
    const segs: { s: SponsorSpec; w: number; textW: number }[] = [];
    let total = 0;
    for (const s of sponsors) {
      setFont(measure, H * 0.44, s.italic);
      const textW = measure.measureText(s.name).width;
      const w = Math.ceil(H * 0.95 + textW + H * 0.75);
      if (total + w > 4096) break;
      segs.push({ s, w, textW });
      total += w;
    }
    const c = document.createElement('canvas');
    c.width = total;
    c.height = H;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = this.theme.tickerBg;
    ctx.fillRect(0, 0, total, H);
    let x = 0;
    for (const { s, w } of segs) {
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, s.bg[0]);
      g.addColorStop(1, s.bg[1]);
      ctx.globalAlpha = 0.35;
      ctx.fillStyle = g;
      ctx.fillRect(x, 0, w, H);
      ctx.globalAlpha = 1;
      drawLogo(ctx, s.logo, x + H * 0.52, H / 2, H * 0.32, s.bg[0], s.accent);
      setFont(ctx, H * 0.44, s.italic);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      // Light text on dark ribbon: use the sponsor's brighter colour
      const fgLum = new THREE.Color(s.fg).getHSL({ h: 0, s: 0, l: 0 }).l;
      ctx.fillStyle = fgLum > 0.5 ? s.fg : s.accent;
      ctx.fillText(s.name, x + H * 0.95, H * 0.53);
      // Separator diamond
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      const dx = x + w - H * 0.42;
      ctx.beginPath();
      ctx.moveTo(dx, H * 0.38);
      ctx.lineTo(dx + H * 0.12, H * 0.5);
      ctx.lineTo(dx, H * 0.62);
      ctx.lineTo(dx - H * 0.12, H * 0.5);
      ctx.closePath();
      ctx.fill();
      x += w;
    }
    ctx.fillStyle = 'rgba(0,0,0,0.2)';
    for (let yy = 3; yy < H; yy += 4) ctx.fillRect(0, yy, total, 1);
    for (let xx = 3; xx < total; xx += 4) ctx.fillRect(xx, 0, 1, H);
    ctx.fillStyle = '#05070b';
    ctx.fillRect(0, 0, total, 4);
    ctx.fillRect(0, H - 4, total, 4);
    return { canvas: c, width: total };
  }

  /** Small soft gradient: bright at v = 0, fading to 0 at v = 1, with faded left/right ends. */
  private buildGlowTexture(): THREE.CanvasTexture {
    const S = 64;
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(S, S);
    for (let y = 0; y < S; y++) {
      // canvas row y=S-1 is v=0 (flipY)
      const v = 1 - y / (S - 1);
      const fall = Math.pow(1 - v, 2.2);
      for (let x = 0; x < S; x++) {
        const u = x / (S - 1);
        const edge = Math.min(1, Math.min(u, 1 - u) / 0.08);
        const a = fall * edge;
        const o = (y * S + x) * 4;
        img.data[o] = 255;
        img.data[o + 1] = 255;
        img.data[o + 2] = 255;
        img.data[o + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private applyOffset(t: number): void {
    const eased = t * t * (3 - 2 * t);
    this.atlasTex.offset.y = -((this.tileIndex + eased) % this.tileCount) / this.tileCount;
  }

  private setMode(mode: BoardMode): void {
    this.mode = mode;
    this.modeTimer = 0;
    this.rollsInMode = 0;
    this.phaseTimer = 0;
    this.rolling = false;
    this.variedMesh.visible = mode === 'varied';
    this.syncMesh.visible = mode === 'sync';
    this.tickerMesh.visible = mode === 'ticker';
    this.fadeTimer = MODE_FADE * 2;
  }

  public update(dt: number): void {
    if (this.disposed) return;
    const step = Math.min(dt, 0.1);
    this.modeTimer += step;

    if (this.mode === 'ticker') {
      this.tickerTex.offset.x = (this.tickerTex.offset.x + (TICKER_SPEED / this.tickerPeriod) * step) % 1;
      if (this.modeTimer > TICKER_TIME) {
        this.tileIndex = (this.tileIndex + 1) % this.tileCount;
        this.applyOffset(0);
        this.setMode('varied');
      }
    } else {
      this.phaseTimer += step;
      if (!this.rolling && this.phaseTimer >= HOLD_TIME) {
        this.rolling = true;
        this.phaseTimer = 0;
      }
      if (this.rolling) {
        const t = Math.min(1, this.phaseTimer / ROLL_TIME);
        this.applyOffset(t);
        if (t >= 1) {
          this.rolling = false;
          this.phaseTimer = 0;
          this.tileIndex = (this.tileIndex + 1) % this.tileCount;
          this.applyOffset(0);
          this.rollsInMode++;
          if (this.mode === 'varied' && this.rollsInMode >= 4) this.setMode('sync');
          else if (this.mode === 'sync' && this.rollsInMode >= 3) this.setMode('ticker');
        }
      }
    }

    // Brief dim-and-flash when the ring switches programme, like a real LED control cut
    let fade = 1;
    if (this.fadeTimer > 0) {
      this.fadeTimer = Math.max(0, this.fadeTimer - step);
      const x = this.fadeTimer / (MODE_FADE * 2);
      fade = 0.25 + 0.75 * Math.abs(x * 2 - 1);
    }
    const b = this.theme.brightness * fade;
    this.faceMat.color.setScalar(b);
    this.tickerMat.color.setScalar(b);

    if (this.glowMat) {
      // In sync mode the whole ring shows one sponsor, so tint the light spill with its colour
      const target =
        this.mode === 'sync' ? this.sponsorColors[this.tileIndex % this.tileCount] : this.neutralGlow;
      this.glowMat.color.lerp(target, Math.min(1, step * 3));
      this.glowMat.opacity = 0.55 + 0.45 * fade;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.group.removeFromParent();
    this.geometries.forEach((g) => g.dispose());
    this.atlasTex.dispose();
    this.tickerTex.dispose();
    this.glowTex?.dispose();
    this.faceMat.dispose();
    this.tickerMat.dispose();
    this.housingMat.dispose();
    this.glowMat?.dispose();
  }
}

/** Evenly pitched row of boards centred on `centres` along one side. */
export function boardRow(
  centres: number[],
  fixed: number,
  axis: 'x' | 'z',
  rotY: number,
  width = 2.66
): BoardPlacement[] {
  return centres.map((c) =>
    axis === 'x' ? { x: c, z: fixed, rotY, width } : { x: fixed, z: c, rotY, width }
  );
}
