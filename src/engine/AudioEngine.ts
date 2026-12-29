import { HitQuality, ShotType } from '../types';

/**
 * Procedural Web Audio Synthesizer with Indoor Arena Convolver Reverb:
 * - Synthesized 1.35s stereo stadium hall impulse response (wet/dry spatial mix)
 * - High-tension stringbed pop & sweet-spot metallic ping
 * - Net-cord tape brush & bounce
 * - Rhythmic court footstep thuds & rubber shoe squeaks
 * - Non-random fatigue panting synced to stamina
 * - Spatial crowd applause & cheer swells
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private dryBus: GainNode | null = null;
  private wetBus: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  public enabled = true;

  public unlock(): void {
    if (!this.enabled) return;
    if (!this.ctx) {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AC) {
        this.ctx = new AC();
        this.setupArenaAcoustics(this.ctx);
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  /** Build indoor tournament stadium acoustic reverb bus */
  private setupArenaAcoustics(ctx: AudioContext): void {
    this.dryBus = ctx.createGain();
    this.dryBus.gain.value = 0.88;
    this.dryBus.connect(ctx.destination);

    this.wetBus = ctx.createGain();
    this.wetBus.gain.value = 0.28;

    // High-cut dampener so arena reverb sounds warm & natural like a high-ceiling sports hall
    const hallDamp = ctx.createBiquadFilter();
    hallDamp.type = 'lowpass';
    hallDamp.frequency.value = 3400;

    this.convolver = ctx.createConvolver();
    this.convolver.buffer = this.createStadiumImpulse(ctx, 1.35, 2.8);

    this.wetBus.connect(hallDamp);
    hallDamp.connect(this.convolver);
    this.convolver.connect(ctx.destination);
  }

  private createStadiumImpulse(ctx: AudioContext, duration: number, decay: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * duration);
    const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const t = i / length;
        // Early pre-delay reflections (~18ms) + smooth exponential hall tail
        const preDelay = i < ctx.sampleRate * 0.018 ? i / (ctx.sampleRate * 0.018) : 1.0;
        const earlyEcho =
          Math.abs(t - 0.045) < 0.004 || Math.abs(t - 0.088) < 0.004 ? 1.45 : 1.0;
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * preDelay * earlyEcho;
      }
    }
    return impulse;
  }

  private connectSpatial(node: AudioNode, ctx: AudioContext, reverbSend = 1.0): void {
    if (this.dryBus && this.wetBus) {
      node.connect(this.dryBus);
      if (reverbSend > 0.01) {
        const send = ctx.createGain();
        send.gain.value = reverbSend;
        node.connect(send);
        send.connect(this.wetBus);
      }
    } else {
      node.connect(ctx.destination);
    }
  }

  private getContext(): AudioContext | null {
    if (!this.enabled) return null;
    if (!this.ctx) this.unlock();
    return this.ctx;
  }

  /** Authentic high-tension badminton stringbed hit sound with shot-specific acoustic rhythm */
  public playHit(
    shotType: ShotType,
    quality: HitQuality,
    isJumpSmash = false,
    isBlackFlash = false
  ): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const isPower = shotType === 'smash' || shotType === 'drive';
    const isSoft = shotType === 'net' || shotType === 'drop';
    const gainScale = isBlackFlash
      ? 1.4
      : isJumpSmash
        ? 1.24
        : isPower
          ? 1.0
          : isSoft
            ? 0.40
            : 0.78;
    const sweetBoost = quality === 'perfect' ? 1.18 : 1.0;

    // 1. Crisp string-bed resonance ping (distinct pitch per shot: hollow net tok vs singing clear vs booming smash!)
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    const startFreq = isBlackFlash
      ? 720
      : isJumpSmash
        ? 620
        : shotType === 'smash'
          ? 530
          : shotType === 'drive'
            ? 475
            : isSoft
              ? 275
              : 415;

    osc.type = isSoft ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(startFreq * sweetBoost, now);
    osc.frequency.exponentialRampToValueAtTime(isSoft ? 140 : 112, now + (isSoft ? 0.038 : 0.085));

    oscGain.gain.setValueAtTime(0.34 * gainScale, now);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + (isSoft ? 0.048 : 0.098));

    osc.connect(oscGain);
    this.connectSpatial(oscGain, ctx, isPower ? 1.45 : isSoft ? 0.45 : 0.85);
    osc.start(now);
    osc.stop(now + 0.115);

    // 2. Sweet-spot metallic harmonic overtone + sub-thump on power smashes / Black Flash
    if (quality === 'perfect' || isJumpSmash || isBlackFlash) {
      const harmonic = ctx.createOscillator();
      const hGain = ctx.createGain();
      harmonic.type = 'sine';
      harmonic.frequency.setValueAtTime(startFreq * (isBlackFlash ? 2.45 : 2.15), now);
      harmonic.frequency.exponentialRampToValueAtTime(420, now + (isBlackFlash ? 0.09 : 0.055));
      hGain.gain.setValueAtTime((isBlackFlash ? 0.22 : 0.14) * gainScale, now);
      hGain.gain.exponentialRampToValueAtTime(0.001, now + (isBlackFlash ? 0.11 : 0.068));
      harmonic.connect(hGain);
      this.connectSpatial(hGain, ctx, 1.5);
      harmonic.start(now);
      harmonic.stop(now + 0.12);
    }

    if (isJumpSmash || isBlackFlash) {
      const sub = ctx.createOscillator();
      const sGain = ctx.createGain();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(isBlackFlash ? 165 : 135, now);
      sub.frequency.exponentialRampToValueAtTime(42, now + 0.12);
      sGain.gain.setValueAtTime(isBlackFlash ? 0.36 : 0.22, now);
      sGain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      sub.connect(sGain);
      this.connectSpatial(sGain, ctx, 1.1);
      sub.start(now);
      sub.stop(now + 0.15);
    }

    // 3. Cork whip crack transient noise
    const dur = isPower ? 0.09 : isSoft ? 0.032 : 0.05;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const env = Math.exp(-i / (data.length * 0.19));
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buf;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(isPower ? 2150 : isSoft ? 980 : 1580, now);
    filter.Q.setValueAtTime(isPower ? 1.45 : 2.3, now);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.50 * gainScale, now);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    noise.connect(filter);
    filter.connect(nGain);
    this.connectSpatial(nGain, ctx, isPower ? 1.55 : isSoft ? 0.42 : 0.72);
    noise.start(now);
  }

  /** Net-cord clip sound */
  public playNetCord(wentOver: boolean): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(wentOver ? 215 : 140, now);
    osc.frequency.exponentialRampToValueAtTime(68, now + 0.12);
    g.gain.setValueAtTime(0.25, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    osc.connect(g);
    this.connectSpatial(g, ctx, 0.7);
    osc.start(now);
    osc.stop(now + 0.15);
  }

  /** Subtle court mat footstep thud during rhythmic badminton footwork */
  public playFootstep(heavy = false): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(heavy ? 128 : 158, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.052);
    g.gain.setValueAtTime(heavy ? 0.088 : 0.044, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.058);
    osc.connect(g);
    this.connectSpatial(g, ctx, 0.45);
    osc.start(now);
    osc.stop(now + 0.062);
  }

  /** Rhythmic two-foot split-step landing double-tap ("tap-tap") synced to opponent contact beat! */
  public playSplitStep(perfect = false): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    [0, 0.036].forEach((offset, idx) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(idx === 0 ? 150 : 132, now + offset);
      osc.frequency.exponentialRampToValueAtTime(52, now + offset + 0.042);
      g.gain.setValueAtTime(perfect ? 0.105 : 0.055, now + offset);
      g.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.048);
      osc.connect(g);
      this.connectSpatial(g, ctx, 0.48);
      osc.start(now + offset);
      osc.stop(now + offset + 0.052);
    });

    if (perfect) {
      // Subtle crisp rhythmic confirmation ping when player nails split-step beat!
      const ping = ctx.createOscillator();
      const pg = ctx.createGain();
      ping.type = 'sine';
      ping.frequency.setValueAtTime(880, now);
      ping.frequency.exponentialRampToValueAtTime(1180, now + 0.06);
      pg.gain.setValueAtTime(0.045, now);
      pg.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
      ping.connect(pg);
      this.connectSpatial(pg, ctx, 0.35);
      ping.start(now);
      ping.stop(now + 0.075);
    }
  }

  /** Rubber shoe court squeak during sharp split-steps, lunges, or direction reversals */
  public playShoeSqueak(): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    const base = 1850 + Math.random() * 520;
    osc.frequency.setValueAtTime(base, now);
    osc.frequency.exponentialRampToValueAtTime(base * 1.26, now + 0.045);
    osc.frequency.exponentialRampToValueAtTime(base * 0.90, now + 0.105);

    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.048, now + 0.018);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.115);

    osc.connect(g);
    this.connectSpatial(g, ctx, 0.95);
    osc.start(now);
    osc.stop(now + 0.125);
  }

  /** Sharp athletic exhale burst on explosive jump smashes & diving saves */
  public playExertion(heavy = false): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const dur = heavy ? 0.19 : 0.13;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const t = i / data.length;
      const env = Math.pow(Math.sin(t * Math.PI), 0.7) * Math.pow(1 - t, 0.75);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(heavy ? 1180 : 1040, now);
    bp.frequency.exponentialRampToValueAtTime(640, now + dur);
    bp.Q.setValueAtTime(2.6, now);

    const g = ctx.createGain();
    g.gain.setValueAtTime(heavy ? 0.095 : 0.06, now);

    src.connect(bp);
    bp.connect(g);
    this.connectSpatial(g, ctx, 0.55);
    src.start(now);
  }

  /** Exertion breathing / panting cue driven deterministically by low stamina */
  public playPant(intensity: number): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const dur = 0.24;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const t = i / data.length;
      const env = Math.sin(t * Math.PI) * Math.pow(1 - t, 0.5);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(920 + intensity * 260, now);
    bp.Q.setValueAtTime(3.0, now);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.055 + intensity * 0.065, now);

    src.connect(bp);
    bp.connect(g);
    this.connectSpatial(g, ctx, 0.35);
    src.start(now);
  }

  /** Warm stadium crowd collective gasp ("Ooooh!") on diving saves or net-cord dribbles */
  public playCrowdGasp(): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const dur = 0.65;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const t = i / data.length;
      const env = Math.pow(Math.sin(t * Math.PI), 1.3);
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(520, now);
    bp.frequency.exponentialRampToValueAtTime(760, now + 0.22);
    bp.frequency.exponentialRampToValueAtTime(420, now + dur);
    bp.Q.setValueAtTime(2.4, now);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.11, now);

    src.connect(bp);
    bp.connect(g);
    this.connectSpatial(g, ctx, 1.35);
    src.start(now);
  }

  /** Dramatic Black Flash shuttle-shatter impact on floor landing! */
  public playBlackFlashShatter(): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    // Deep court thud
    const sub = ctx.createOscillator();
    const sGain = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(145, now);
    sub.frequency.exponentialRampToValueAtTime(34, now + 0.18);
    sGain.gain.setValueAtTime(0.42, now);
    sGain.gain.exponentialRampToValueAtTime(0.001, now + 0.21);
    sub.connect(sGain);
    this.connectSpatial(sGain, ctx, 1.3);
    sub.start(now);
    sub.stop(now + 0.22);

    // High-frequency crisp feather/cork shatter crackle
    const dur = 0.26;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const env = Math.exp(-i / (data.length * 0.22));
      data[i] = (Math.random() * 2 - 1) * env;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(2200, now);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.28, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);

    src.connect(hp);
    hp.connect(g);
    this.connectSpatial(g, ctx, 1.45);
    src.start(now);
  }

  /** Spatial stadium crowd applause & cheer swell */
  public playCrowdCheer(bigRally: boolean): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const dur = bigRally ? 1.65 : 1.05;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      const t = i / data.length;
      const attack = Math.min(1, t / 0.14);
      const decay = Math.pow(1 - t, 1.25);
      // Slight clap texture modulation
      const clapMod = 0.85 + 0.15 * Math.sin(i * 0.035);
      data[i] = (Math.random() * 2 - 1) * attack * decay * clapMod;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(bigRally ? 1150 : 920, now);
    filter.Q.setValueAtTime(0.85, now);

    const g = ctx.createGain();
    g.gain.setValueAtTime(bigRally ? 0.15 : 0.09, now);

    src.connect(filter);
    filter.connect(g);
    this.connectSpatial(g, ctx, 1.45);
    src.start(now);
  }

  /** Point scored broadcast chime */
  public playPointChime(playerWon: boolean): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const freqs = playerWon ? [523.25, 659.25, 783.99] : [392.0, 329.63];

    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(f, now + idx * 0.07);
      g.gain.setValueAtTime(0.085, now + idx * 0.07);
      g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.07 + 0.24);
      osc.connect(g);
      this.connectSpatial(g, ctx, 0.85);
      osc.start(now + idx * 0.07);
      osc.stop(now + idx * 0.07 + 0.26);
    });
  }
}
