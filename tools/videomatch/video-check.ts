// Headless check of the video path of the video-match shell: load a local video through the panel's file input,
// calibrate from a calibration JSON, frame-step, rate, loop A-B, offset, and a click-to-calibrate drag.
//   node --experimental-strip-types tools/videomatch/video-check.ts --url file:///abs/dist/index.html \
//        --video /abs/clip.webm --calib /abs/camera-check.json --out <dir>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const arg = (k: string, d = '') => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const chrome = arg('--chrome', '/root/.cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome');
const url = arg('--url');
const video = arg('--video');
const calibSrc = arg('--calib');
const out = arg('--out', '/tmp/vm-video-check');
const ppPath = arg('--puppeteer', '/home/claude/chrome/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js');
mkdirSync(out, { recursive: true });

// camera-check.json -> clicked points = true projections (same names the solver uses)
const cc = JSON.parse(readFileSync(calibSrc, 'utf8'));
const { default: puppeteer } = await import(ppPath);
const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const errors: string[] = [];
const checks: Array<{ name: string; ok: boolean; info?: unknown }> = [];
const check = (name: string, ok: boolean, info?: unknown) => checks.push({ name, ok, info });
try {
  const page = await browser.newPage();
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  await page.goto(`${url}?videomatch`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!(window as any).__island?.videoMatch, { timeout: 30000 });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // load the video through the real <input type=file>
  const input = await page.$('#vm-panel input[data-f=video]');
  await input.uploadFile(video);
  await page.waitForFunction(() => (window as any).__island.videoMatch.getState().media.kind === 'video' &&
    (window as any).__island.videoMatch.getState().media.width > 100, { timeout: 20000 });
  const st0 = await page.evaluate(() => (window as any).__island.videoMatch.getState());
  check('video loaded at native size', st0.media.width === 1280 && st0.media.height === 720, st0.media);

  const pts = cc.truthPoints as Array<{ name: string; u: number; v: number }>;
  const res = await page.evaluate((p: unknown) => {
    const vm = (window as any).__island.videoMatch;
    vm.setCalibration(p, 1280, 720);
    vm.showPanel(false);
    vm.setSimMode('pause');
    vm.setCourtOnly(true);
    vm.setOpacity(0.5);
    return vm.getSolution();
  }, pts);
  check('solved from calibration points', !!res && res.rmsPx < 2, res && { fov: res.fovYDeg, rms: res.rmsPx });

  // frame stepping (30 fps default without a track)
  const t = await page.evaluate(async () => {
    const vm = (window as any).__island.videoMatch;
    const v = vm.ctx.video as HTMLVideoElement;
    const seek = (fn: () => void) => new Promise<void>((r) => { v.addEventListener('seeked', () => r(), { once: true }); fn(); });
    await seek(() => vm.setVideoTime(1.0));
    const a = v.currentTime;
    await seek(() => vm.stepFrames(1));
    const b = v.currentTime;
    await seek(() => vm.stepFrames(-10));
    const c = v.currentTime;
    vm.setOffsetMs(120);
    const tt = vm.ctx.videoTime();
    return { a, b, c, trackTime: tt, media: vm.mediaTime() };
  });
  check('frame step +1 = 1/30 s', Math.abs(t.b - t.a - 1 / 30) < 1e-3, t);
  check('frame step -10', Math.abs(t.c - (t.b - 10 / 30)) < 1e-3, t);
  check('ctx.videoTime = media + offset', Math.abs(t.trackTime - (t.media + 0.12)) < 1e-6, t);

  // playback at 0.5x with loop A-B
  await page.evaluate(() => {
    const vm = (window as any).__island.videoMatch;
    vm.setOffsetMs(0);
    vm.setRate(0.5);
    vm.setLoop(0.5, 1.0, true);
    vm.setVideoTime(0.5);
    vm.play();
  });
  const samples: number[] = [];
  for (let i = 0; i < 16; i++) {
    await sleep(250);
    samples.push(await page.evaluate(() => (window as any).__island.videoMatch.mediaTime()));
  }
  const st1 = await page.evaluate(() => (window as any).__island.videoMatch.getState());
  check('playing at 0.5x', st1.time.playing && st1.time.rate === 0.5, st1.time);
  check('loop keeps time inside A-B', samples.every((s) => s >= 0.45 && s <= 1.12) && Math.max(...samples) > 0.8, samples);
  await page.evaluate(() => (window as any).__island.videoMatch.pause());

  // keyboard: V toggles panel, '.' steps one frame, '2' side view
  await page.evaluate(() => (window as any).__island.videoMatch.setVideoTime(2.0));
  await sleep(300);
  await page.keyboard.press('Period');
  await sleep(300);
  await page.keyboard.press('KeyV');
  await page.keyboard.press('Digit2');
  await sleep(300);
  const st2 = await page.evaluate(() => ({
    s: (window as any).__island.videoMatch.getState(),
    panelHidden: document.getElementById('vm-panel')!.classList.contains('vm-hidden'),
  }));
  check('key . stepped a frame', Math.abs(st2.s.time.media - (2 + 1 / 30)) < 2e-3, st2.s.time);
  check('key V showed panel', st2.panelHidden === false);
  check('key 2 = side view', st2.s.view === 'side');
  await page.screenshot({ path: join(out, 'video_side_panel.png') });

  // click-to-calibrate: clear, click the 4 corners + 2 post tops at their known pixels, auto-solve
  await page.keyboard.press('Digit1');
  const target = pts.filter((p: any) => ['far_left', 'far_right', 'net_post_left_top', 'net_post_right_top', 'near_short_service_left_doubles', 'near_short_service_right_doubles'].includes(p.name));
  await page.evaluate(() => {
    const vm = (window as any).__island.videoMatch;
    vm.mode.points.clear();
    vm.setCalibrating(true);
  });
  for (const p of target) {
    await page.evaluate((n: string) => { (window as any).__island.videoMatch.mode.selected = n; }, p.name);
    // panel covers the left; the click goes to the overlay canvas at the same screen px (1280x720 = native)
    await page.evaluate(() => (window as any).__island.videoMatch.showPanel(false));
    await page.mouse.click(p.u, p.v);
  }
  // drag one point by +6 px and back by keyboard nudges
  const fl = target.find((p: any) => p.name === 'far_left');
  await page.mouse.move(fl.u, fl.v);
  await page.mouse.down();
  await page.mouse.move(fl.u + 6, fl.v, { steps: 3 });
  await page.mouse.up();
  const dragged = await page.evaluate(() => (window as any).__island.videoMatch.getState().points.find((p: any) => p.name === 'far_left'));
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowLeft');
  const st3 = await page.evaluate(() => (window as any).__island.videoMatch.getState());
  const flNow = st3.points.find((p: any) => p.name === 'far_left');
  check('click placed 6 points', st3.points.length === 6, st3.points.map((p: any) => p.name));
  check('drag moved point by ~6 px', Math.abs(dragged.u - (fl.u + 6)) < 1.01, { dragged, fl });
  check('arrow nudges back 12 x 0.5 px', Math.abs(flNow.u - fl.u) < 1.01, flNow);
  check('auto-solve after clicks', !!st3.solution && st3.solution.rmsPx < 2, st3.solution && { fov: st3.solution.fovYDeg, rms: st3.solution.rmsPx });
  await page.evaluate(() => (window as any).__island.videoMatch.showPanel(true));
  await sleep(200);
  await page.screenshot({ path: join(out, 'video_click_calibrate.png') });
} finally {
  await browser.close();
}
const fails = checks.filter((c) => !c.ok);
writeFileSync(join(out, 'video-check.json'), JSON.stringify({ checks, errors }, null, 2));
for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok ? '' : ' ' + JSON.stringify(c.info)}`);
console.log(`${checks.length - fails.length}/${checks.length} passed, ${errors.length} page errors`);
process.exit(fails.length || errors.length ? 1 : 0);
