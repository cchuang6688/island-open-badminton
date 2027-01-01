#!/usr/bin/env node
// Online play Phase 1 check: the scripted test player (BotController, ?bot) plays MS / WS against the AI from
// the near half and from the far half through the human code path. Both halves should give the same kind of
// numbers (shots accepted, points, no errors).
//   node tools/online/side-test.mjs --url file:///abs/dist/index.html [--seconds 120] [--mode MS] [--seeds 1,2,3]
import { CDP, launchChrome, openPage, defaultChromeOpts } from './cdp.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), [])
);
const url = args.url;
const seconds = Number(args.seconds || 120);
const mode = args.mode || 'MS';
const seeds = String(args.seeds || '1,2,3').split(',').map(Number);
const control = args.control || 'mouse';
if (!url) throw new Error('--url required');

async function run(side, seed) {
  const chrome = await launchChrome(defaultChromeOpts(args.chrome));
  const cdp = new CDP(chrome.wsUrl);
  try {
    await cdp.connect();
    const q = `?stats&simmanual&simseed=${seed}&bot=${seed + 10}&side=${side}`;
    const page = await openPage(cdp, url + q);
    for (let i = 0; i < 100; i++) {
      if (await page.evaluate('Boolean(window.__island && window.__island.game)').catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await page.evaluate(`(() => { const I = window.__island; I.game.startMatch({ discipline: ${JSON.stringify(mode)},
      controlMode: ${JSON.stringify(control)}, soundEnabled: false, pointsToWin: 21, setsToWin: 2, difficulty: 'club' });
      I.stats && I.stats.reset(); return true; })()`);
    const hz = 120;
    for (let t = 0; t < seconds; t++) {
      await page.evaluate(`(() => { const g = window.__island.game; for (let i = 0; i < ${hz}; i++) g.stepFrame(${1 / hz}); })()`);
    }
    const r = await page.evaluate(`(() => {
      const st = window.__island.stats, g = window.__island.game;
      const side = ${JSON.stringify(side)};
      const mine = st.shots.filter((s) => s.team === side), theirs = st.shots.filter((s) => s.team !== side);
      const won = st.rallies.filter((r) => r.winner === side).length;
      const kinds = {}; for (const s of mine) kinds[s.shotType] = (kinds[s.shotType] || 0) + 1;
      return { rallies: st.rallies.length, won, shotsBot: mine.length, shotsAi: theirs.length, kinds,
        reasons: st.rallies.reduce((o, r) => ((o[r.reason] = (o[r.reason] || 0) + 1), o), {}),
        score: g.rules ? null : null, localSide: g.getLocalSide() };
    })()`);
    return { side, seed, ...r, errors: page.errors.length, errorSample: page.errors.slice(0, 3) };
  } finally {
    cdp.close();
    chrome.kill();
  }
}

const rows = [];
for (const seed of seeds) for (const side of ['near', 'far']) rows.push(await run(side, seed));
for (const r of rows) console.log(JSON.stringify(r));
const sum = (side, k) => rows.filter((r) => r.side === side).reduce((a, r) => a + r[k], 0);
for (const side of ['near', 'far']) {
  console.log(`${side}: rallies ${sum(side, 'rallies')}, bot won ${sum(side, 'won')}, bot shots ${sum(side, 'shotsBot')}, AI shots ${sum(side, 'shotsAi')}, errors ${sum(side, 'errors')}`);
}
