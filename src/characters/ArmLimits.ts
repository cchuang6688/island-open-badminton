/**
 * Joint limits for the skinned racket arm (motion-model-plan M4). Pure data, no three.js import, so the
 * numeric self-test (tools/motion/check-swing-twist.mjs) can check them against the procedural poses.
 *
 * Frames are the skinned avatar's bone frames, which equal the procedural rig's rest frames
 * (character space: +Z forward, +X = character left, so the racket (right) arm hangs at -X; every bone
 * points along its local -Y).
 *
 * The limits are deliberately generous: they only catch anatomically impossible combinations that
 * Euler interpolation can produce, and must not clip the authored strokes (see the survey in the
 * self-test).
 */

const DEG = Math.PI / 180;

export const RACKET_ARM_LIMITS = {
  shoulder: {
    /**
     * Centre of the swing cone for the upper-arm direction, in the clavicle frame: lateral (-X) and
     * forward (+Z), level. Every authored arm direction (hanging, overhead, across the chest in the
     * follow-through) lies within ~133 deg of it; reaching behind the back toward the far side does not.
     */
    coneCentre: { x: -0.8, y: 0, z: 0.6 },
    coneHalfAngle: 145 * DEG,
    /**
     * Upper-arm twist about its long axis (-Y), measured relative to the cone-centre reference frame
     * (the arm hanging at rest reads ~0; POSITIVE = external rotation for the right arm, i.e. negative
     * rShY, because the bone axis is -Y). The window is taken modulo 2 pi and may pass +-180 deg.
     * Authored poses (rShY -1.8 .. +0.45 on every stroke's rShX/rShZ, see the self-test survey) span
     * about -20 .. +201 deg here: overhead arms carry a large twist offset from the XYZ Euler order of
     * the procedural rig. The window only rejects strong internal rotation: about rShY > +1.0 rad with
     * the arm straight down or across the chest in the follow-through, > +1.6 rad in the relaxed
     * ready pose (M1 contact is about +0.1).
     */
    twistMin: -60 * DEG,
    twistMax: 225 * DEG,
  },
  elbow: {
    /** Flexion range (0 = straight arm). Hyperextension is already prevented by the two-bone IK. */
    flexMin: 0,
    flexMax: 150 * DEG,
  },
  wrist: {
    /**
     * Measured in the procedural forearm frame (forearm hinge + procedural pronation), i.e. in the
     * convention of the procedural wrist joint (rWristX / rWristZ); the procedural wrist twist rWristY is
     * not a wrist motion here (it is moved onto the forearm twist chain).
     * Flexion / extension about local X, radians; NEGATIVE = palmar flexion (the smash snap).
     * Plan M4: +-70 deg. Extension keeps +70 (authored max ~55 deg); flexion is widened to -95 because
     * the legacy smash / jump-smash follow-through reaches rWristX -1.4 .. -1.48 rad (80-85 deg, ~90 with
     * the face-yaw coupling). Clipping the skinned hand would turn the fist off the racket grip, since
     * the racket follows the procedural wrist.
     */
    flexMin: -95 * DEG,
    flexMax: 70 * DEG,
    /** Radial / ulnar deviation about local Z (procedural rWristZ), radians. Plan M4: +-30 deg (authored <= ~11). */
    devMin: -30 * DEG,
    devMax: 30 * DEG,
  },
  /** Share of the elbow-to-hand twist carried by the forearm twist bone (rest stays on the forearm) */
  foreTwistShare: 0.5,
  /**
   * Safety cap on the elbow-to-hand twist moved onto the forearm (rad). Authored poses stay within
   * about -137 .. +113 deg (self-test survey, incl. the face-yaw wrist twist); any excess stays on the
   * hand, so the racket is never affected.
   */
  foreTwistMax: 200 * DEG,
} as const;
