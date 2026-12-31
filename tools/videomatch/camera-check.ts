// Headless end-to-end check of the video-match camera solve (src/debug/videomatch).
//   node --experimental-strip-types tools/videomatch/camera-check.ts --chrome <chrome> --url file:///abs/dist/index.html \
//        --out <dir> [--puppeteer /abs/path/to/puppeteer/lib/esm/puppeteer/puppeteer.js] [--noise 1] [--seed 7]
//
// 1. Pose the game camera at a known broadcast camera (court-only view, players frozen), screenshot = "before".
// 2. Project the true court points with the live three.js camera, add +-noise px, feed them as the clicked points.
// 3. Solve, apply the solved camera, screenshot = "after"; report fov / position / angle errors, the reprojection
//    of the 3D net-post tops and of every player joint (true camera vs solved camera, px at 1280x720).
// 4. Use the "before" screenshot as the video background and save side-by-side / overlay / onion / wipe views.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { lookAtParams, paramsToSolution, quatAngleDeg, type Vec3 } from '../../src/debug/videomatch/CameraSolve.ts';

const arg = (k: string, d = '') => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const chrome = arg('--chrome', '/root/.cache/puppeteer/chrome/linux-131.0.6778.204/chrome-linux64/chrome');
const url = arg('--url');
const out = arg('--out', '/tmp/vm-check');
const noise = Number(arg('--noise', '1'));
let seed = Number(arg('--seed', '7'));
const ppPath = arg('--puppeteer', '/home/claude/chrome/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js');
if (!url) throw new Error('--url required');
mkdirSync(out, { recursive: true });
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);

const W = 1280, H = 720;
const CAM = { eye: [0.4, 8.4, 17.6] as Vec3, target: [0, 0.2, -0.4] as Vec3, fov: 30 };
const truthSol = paramsToSolution(lookAtParams(CAM.eye, CAM.target, CAM.fov, W, H), W, H, 0, 0);
const POINTS = [
  'near_left', 'near_right', 'far_left', 'far_right',
  'near_short_service_left_doubles', 'near_short_service_right_doubles',
  'far_short_service_centre', 'near_long_service_centre',
  'net_post_left_top', 'net_post_right_top',
];

const { default: puppeteer } = await import(ppPath);
const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', `--window-size=${W},${H}`],
  defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
});
const errors: string[] = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e: Error) => errors.push(String(e)));
  page.on('console', (m: { type(): string; text(): string }) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.goto(`${url}?videomatch`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!(window as any).__island?.videoMatch, { timeout: 30000 });
  const frames = (n = 3) => page.evaluate((k: number) => new Promise<void>((res) => {
    const step = () => (k-- <= 0 ? res() : requestAnimationFrame(step));
    step();
  }), n);

  // ---- 1. known broadcast camera, frozen players mid-rally
  await page.evaluate((sol: unknown) => {
    const vm = (window as any).__island.videoMatch;
    const game = vm.ctx.game;
    vm.showPanel(false);
    vm.setSimMode('pause');
    vm.setCalibration([], 1280, 720);
    game.startMatch({ controlMode: 'ai_vs_ai', discipline: 'MS' });
    vm.setHud(false);
    for (let i = 0; i < 240 * 4; i++) game.stepFrame(1 / 240);
    vm.setCourtOnly(true);
    vm.setView('overlay');
    vm.setOpacity(1);
    vm.setShowCourtLines(false);
    vm.setShowPoints(false);
    vm.applySolution(sol);
  }, truthSol);
  await frames();
  const before = join(out, 'before_true_camera.png');
  await page.screenshot({ path: before });

  // court positions come from the page module (same table the solver uses)
  const truePx = await page.evaluate((names: string[]) => {
    const vm = (window as any).__island.videoMatch;
    const C = vm.courtPoints as Record<string, [number, number, number]>;
    const h = vm.ctx.game.getVideoMatchHandles();
    const joints: Array<[number, number, number]> = [];
    for (const p of h.players()) {
      const j = p.getMotionProbe(true).joints as Record<string, { x: number; y: number; z: number }>;
      for (const k of Object.keys(j)) joints.push([j[k].x, j[k].y, j[k].z]);
    }
    return {
      points: names.map((n) => ({ name: n, X: C[n], px: vm.projectThree(...C[n]) })),
      joints: joints.map((X) => ({ X, px: vm.projectThree(...X) })),
      canvas: { w: h.renderer.domElement.width, h: h.renderer.domElement.height },
      state: vm.getState(),
    };
  }, POINTS);

  const clicked = truePx.points.map((p: { name: string; px: { u: number; v: number } }) => ({
    name: p.name,
    u: p.px.u + (rnd() * 2 - 1) * noise,
    v: p.px.v + (rnd() * 2 - 1) * noise,
  }));

  // ---- 2./3. solve from the noisy clicks and apply
  const solved = await page.evaluate((pts: unknown) => {
    const vm = (window as any).__island.videoMatch;
    vm.setCalibration(pts, 1280, 720);
    const r = vm.solve();
    return { solution: r.solution, residuals: r.residuals, init: r.init, initFov: r.initFovYDeg };
  }, clicked);
  await frames();
  const after = join(out, 'after_solved_camera.png');
  await page.screenshot({ path: after });

  const reproj = await page.evaluate((tp: any) => {
    const vm = (window as any).__island.videoMatch;
    const err = (a: { u: number; v: number } | null, b: { u: number; v: number } | null) => (a && b ? Math.hypot(a.u - b.u, a.v - b.v) : NaN);
    const posts = ['net_post_left_top', 'net_post_right_top'].map((n) => {
      const t = tp.points.find((p: any) => p.name === n);
      return { name: n, three: err(vm.projectThree(...t.X), t.px), shell: err(vm.project(...t.X), t.px) };
    });
    const j = tp.joints.map((q: any) => err(vm.projectThree(...q.X), q.px)).filter((v: number) => Number.isFinite(v));
    const sh = tp.joints.map((q: any) => {
      const a = vm.project(...q.X), b = vm.projectThree(...q.X);
      return a && b ? Math.hypot(a.u - b.u, a.v - b.v) : NaN;
    }).filter((v: number) => Number.isFinite(v));
    return {
      posts,
      jointsN: j.length,
      jointsMeanPx: j.reduce((a: number, v: number) => a + v, 0) / j.length,
      jointsMaxPx: Math.max(...j),
      shellVsThreeMaxPx: Math.max(...sh),
    };
  }, truePx);

  // ---- 4. use the "before" screenshot as the video and save the comparison views
  const { readFileSync } = await import('node:fs');
  const dataUrl = 'data:image/png;base64,' + readFileSync(before).toString('base64');
  await page.evaluate(async (u: string) => {
    const vm = (window as any).__island.videoMatch;
    await vm.setBackgroundImage(u);
    vm.setShowCourtLines(true);
    vm.setShowPoints(true);
  }, dataUrl);
  const shots: Record<string, string> = {};
  for (const [view, opts] of [
    ['side', {}],
    ['overlay', { opacity: 0.5 }],
    ['onion', {}],
    ['wipe', { wipe: 0.5 }],
    ['diff', {}],
  ] as Array<[string, { opacity?: number; wipe?: number }]>) {
    await page.evaluate((v: string, o: { opacity?: number; wipe?: number }) => {
      const vm = (window as any).__island.videoMatch;
      vm.setView(v);
      if (o.opacity != null) vm.setOpacity(o.opacity);
      if (o.wipe != null) vm.setWipe(o.wipe);
    }, view, opts);
    await frames(6);
    shots[view] = join(out, `view_${view}.png`);
    await page.screenshot({ path: shots[view] });
  }
  // the panel itself (calibration list with residuals)
  await page.evaluate(() => {
    const vm = (window as any).__island.videoMatch;
    vm.setView('overlay');
    vm.setOpacity(0.6);
    vm.showPanel(true);
    vm.setCalibrating(true);
  });
  await frames(4);
  shots.panel = join(out, 'panel_calibrate.png');
  await page.screenshot({ path: shots.panel });

  // off-centre principal point (setViewOffset path) and a letterboxed window: shell projection == renderer
  const extra = await page.evaluate((sol: any) => {
    const vm = (window as any).__island.videoMatch;
    vm.setCalibrating(false);
    vm.showPanel(false);
    const C = vm.courtPoints as Record<string, [number, number, number]>;
    vm.applySolution({ ...sol, principal: [700, 330] });
    let maxPP = 0;
    for (const X of Object.values(C)) {
      const a = vm.project(...X), b = vm.projectThree(...X);
      if (a && b) maxPP = Math.max(maxPP, Math.hypot(a.u - b.u, a.v - b.v));
    }
    vm.applySolution(sol);
    return { principalShiftShellVsThreeMaxPx: maxPP };
  }, solved.solution);
  await page.setViewport({ width: 1100, height: 760, deviceScaleFactor: 1 });
  await frames(4);
  const lb = await page.evaluate(() => {
    const vm = (window as any).__island.videoMatch;
    const st = vm.getState();
    const h = vm.ctx.game.getVideoMatchHandles();
    const cr = h.renderer.domElement.getBoundingClientRect();
    const ov = document.getElementById('vm-overlay')!.getBoundingClientRect();
    return { videoRect: st.videoRect, canvasRect: { x: cr.x, y: cr.y, w: cr.width, h: cr.height }, overlayRect: { x: ov.x, y: ov.y, w: ov.width, h: ov.height } };
  });
  shots.letterbox = join(out, 'view_letterbox_1100x760.png');
  await page.screenshot({ path: shots.letterbox });

  const s = solved.solution;
  const report = {
    ...extra,
    letterbox: lb,
    truth: { fovYDeg: CAM.fov, position: CAM.eye, quaternion: truthSol.quaternion },
    noisePx: noise,
    solved: s,
    init: solved.init,
    initFovYDeg: solved.initFov,
    fovErrDeg: Math.abs(s.fovYDeg - CAM.fov),
    posErrM: Math.hypot(s.position[0] - CAM.eye[0], s.position[1] - CAM.eye[1], s.position[2] - CAM.eye[2]),
    angErrDeg: quatAngleDeg(s.quaternion, truthSol.quaternion),
    residuals: solved.residuals.map((r: any) => ({ name: r.name, errPx: r.errPx })),
    truthPoints: truePx.points.map((p: any) => ({ name: p.name, u: p.px.u, v: p.px.v })),
    clicked,
    reprojection: reproj,
    canvas: truePx.canvas,
    layout: { videoRect: truePx.state.videoRect, gameRect: truePx.state.gameRect },
    images: { before, after, ...shots },
    pageErrors: errors,
  };
  writeFileSync(join(out, 'camera-check.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, residuals: undefined, solved: { fovYDeg: s.fovYDeg, position: s.position, rmsPx: s.rmsPx } }, null, 2));
} finally {
  await browser.close();
}
if (errors.length) {
  console.log(`${errors.length} page errors`);
  process.exit(1);
}
