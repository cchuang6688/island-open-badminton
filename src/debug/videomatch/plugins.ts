import type { VideoMatchPlugin } from './types';
import { PuppetDriverPlugin } from './PuppetDriver';
import { PoseOverlay2DPlugin } from './PoseOverlay2D';
import { MatchMetricsPlugin } from './MatchMetrics';

/**
 * Plugins the video-match shell attaches (track puppet, 2D pose overlay, metrics), in this order: the puppet
 * normalises the track and records the game response in onTrack, the overlay and the metrics read that.
 */
export const VIDEO_MATCH_PLUGINS: Array<() => VideoMatchPlugin> = [
  () => new PuppetDriverPlugin(),
  () => new PoseOverlay2DPlugin(),
  () => new MatchMetricsPlugin(),
];
