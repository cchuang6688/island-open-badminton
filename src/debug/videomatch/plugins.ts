import type { VideoMatchPlugin } from './types';

/** Plugins the video-match shell attaches (track puppet, 2D pose overlay, metrics). */
export const VIDEO_MATCH_PLUGINS: Array<() => VideoMatchPlugin> = [];
