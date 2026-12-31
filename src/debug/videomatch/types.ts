/**
 * Video-match mode (?videomatch, key V): shared contracts.
 *
 * Coordinates: court metres, same convention as the game and tools/m6-auto/court_homography.py:
 *   x lateral (left = -x as seen from the near baseline), y up, z along the court, net at z = 0,
 *   near half z in [0, +6.7], far half z in [-6.7, 0]. Video pixels: u right, v down, origin top-left,
 *   in the video's native resolution (video.videoWidth x video.videoHeight).
 *
 * Ownership: CameraSolve.ts + VideoMatchMode.ts (camera/overlay/timeline/UI shell) and the track side
 * (TrackFormat.ts, PuppetDriver.ts, PoseOverlay2D.ts, MatchMetrics.ts) talk only through these types.
 */

/** One named court landmark clicked or detected in the video (court position from its name). */
export interface CourtPointPx {
  /** Name as in court_homography.COURT_POINTS, e.g. "near_left", "far_short_service_centre", or
   *  "net_post_left_top" / "net_post_right_top" (3D points at y = 1.55, x = -/+3.05, z = 0). */
  name: string;
  u: number;
  v: number;
}

/** MediaPipe Pose landmark in full-frame video pixels (33 per frame, BlazePose order). */
export type Landmark2D = [u: number, v: number, visibility: number];

export interface TrackPlayerFrame {
  /** Video time, seconds from the start of the video file. */
  t: number;
  conf: number;
  /** 33 BlazePose landmarks in video px, or null when the pose was not found. */
  kp: Landmark2D[] | null;
  /** Court-plane points (metres, x/z) through the ground homography; null = not measured. */
  pelvis: [number, number] | null;
  lAnkle: [number, number] | null;
  rAnkle: [number, number] | null;
  lContact: [number, number] | null;
  rContact: [number, number] | null;
}

export interface TrackEvent {
  t: number;
  player: string;
  /** step_land / step_off / split_land / lunge_land / hit ... */
  type: string;
  foot?: 'L' | 'R';
  x?: number;
  z?: number;
}

/** tools/m6-auto/extract_timing.py --dump-track output, also hand-made files. */
export interface TrackFile {
  format: 'island-video-track';
  version: 1;
  video: { file?: string; fps: number; width: number; height: number; title?: string; url?: string; t0?: number };
  court_px: CourtPointPx[];
  /** Optional court(x, z, 1) -> image(u, v, w) 3x3 row-major, from the extractor. */
  homography?: number[][] | null;
  players: Array<{ id: string; side: 'near' | 'far'; gender?: 'M' | 'W'; frames: TrackPlayerFrame[] }>;
  events: TrackEvent[];
  notes?: string;
}

/** Pinhole camera recovered from court points (square pixels, principal point = image centre
 *  unless solved). position/quaternion are three.js world (= court) space, camera looks down -Z. */
export interface CameraSolution {
  width: number;
  height: number;
  fovYDeg: number;
  /** Principal point in px (cx, cy). */
  principal: [number, number];
  position: [number, number, number];
  quaternion: [number, number, number, number];
  /** RMS reprojection error over the points used, px. */
  rmsPx: number;
  pointsUsed: number;
}

/** What the video-match shell gives a plugin. */
export interface VideoMatchContext {
  /** The running game (typed loosely so debug code stays decoupled). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  game: any;
  /** Current video time (s) and the matching game/sim time offset handling are owned by the shell. */
  videoTime(): number;
  video: HTMLVideoElement | null;
  track: TrackFile | null;
  solution: CameraSolution | null;
  /** 2D canvas laid exactly over the video area, sized to the video's native px (CSS-scaled). */
  overlay: CanvasRenderingContext2D;
  /** Project a court/world point to video px with the solved camera (null before a solve). */
  project(x: number, y: number, z: number): { u: number; v: number } | null;
  /** Panel element a plugin may append its own controls / plots to. */
  panel: HTMLElement;
  /** Log line in the mode's status area. */
  log(msg: string): void;
}

export interface VideoMatchPlugin {
  readonly name: string;
  attach(ctx: VideoMatchContext): void;
  /** Called every rendered frame after the shell has synced video + camera. */
  onFrame(ctx: VideoMatchContext): void;
  /** Called when a new track file was loaded (or cleared with null). */
  onTrack?(ctx: VideoMatchContext, track: TrackFile | null): void;
  detach(): void;
}
