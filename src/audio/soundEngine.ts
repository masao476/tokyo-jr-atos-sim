/**
 * TOKYO ATOS-23 — Procedural Web Audio Synthesizer (src/audio/soundEngine.ts)
 *
 * Synthesizes all 8 ATOS control-room AudioEvents via Web Audio API with
 * zero external audio files. Lazy AudioContext creation/unlock on first gesture.
 */

import type { AudioEvent } from '../sim/types';

export type SoundCategory = 'alarms' | 'operations' | 'atos';

export interface SoundSettings {
  muted: boolean;
  volume: number;
  categories: Record<SoundCategory, boolean>;
}

const EVENT_CATEGORY: Record<AudioEvent, SoundCategory> = {
  ALARM_EMERGENCY: 'alarms',
  PROTECTION_RADIO: 'alarms',
  ALARM_WIND: 'alarms',
  CROWD_WARNING: 'alarms',
  CLICK_OK: 'operations',
  ROUTE_LOCK: 'operations',
  BLOCK_REJECT: 'operations',
  ATOS_CHIME: 'atos',
  RADIO_BEEP: 'atos',
  MISSION_ALERT: 'atos',
  MISSION_CLEAR: 'atos',
  MISSION_FAIL: 'alarms',
};

const EVENT_MIN_COOLDOWN_MS: Record<AudioEvent, number> = {
  ALARM_EMERGENCY: 600,
  PROTECTION_RADIO: 900,
  ALARM_WIND: 800,
  CROWD_WARNING: 1200,
  CLICK_OK: 40,
  ROUTE_LOCK: 70,
  BLOCK_REJECT: 180,
  ATOS_CHIME: 400,
  RADIO_BEEP: 200,
  MISSION_ALERT: 500,
  MISSION_CLEAR: 350,
  MISSION_FAIL: 450,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export class AtosSoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private volume = 0.55;
  private categories: Record<SoundCategory, boolean> = {
    alarms: true,
    operations: true,
    atos: true,
  };
  private lastPlayedMs: Partial<Record<AudioEvent, number>> = {};

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    if (!this.ctx) {
      try {
        this.ctx = new AudioCtx();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.muted ? 0 : this.volume;
        this.masterGain.connect(this.ctx.destination);
      } catch {
        this.ctx = null;
        this.masterGain = null;
        return null;
      }
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Ignore resume rejections prior to user gesture
      });
    }

    return this.ctx;
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer;
    }
    const len = Math.floor(ctx.sampleRate * 0.12);
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buffer;
    return buffer;
  }

  /** Unlock AudioContext lazily on user pointer/key gesture. */
  unlock(): void {
    this.ensureContext();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.015);
    }
  }

  setVolume(volume: number): void {
    this.volume = clamp01(volume);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.015);
    }
  }

  setCategoryEnabled(category: SoundCategory, enabled: boolean): void {
    this.categories[category] = enabled;
  }

  getSettings(): SoundSettings {
    return {
      muted: this.muted,
      volume: this.volume,
      categories: { ...this.categories },
    };
  }

  play(event: AudioEvent): void {
    if (this.muted || this.volume <= 0.001) return;
    const category = EVENT_CATEGORY[event];
    if (!this.categories[category]) return;

    const nowMs = performance.now();
    const prev = this.lastPlayedMs[event] ?? -Infinity;
    if (nowMs - prev < EVENT_MIN_COOLDOWN_MS[event]) return;

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || ctx.state !== 'running') return;
    this.lastPlayedMs[event] = nowMs;

    const t0 = ctx.currentTime + 0.005;

    switch (event) {
      case 'ALARM_EMERGENCY':
        this.playEmergencyAlarm(ctx, this.masterGain, t0);
        break;
      case 'PROTECTION_RADIO':
        this.playProtectionRadio(ctx, this.masterGain, t0);
        break;
      case 'ALARM_WIND':
        this.playWindAlarm(ctx, this.masterGain, t0);
        break;
      case 'CLICK_OK':
        this.playClickOk(ctx, this.masterGain, t0);
        break;
      case 'ROUTE_LOCK':
        this.playRouteLock(ctx, this.masterGain, t0);
        break;
      case 'BLOCK_REJECT':
        this.playBlockReject(ctx, this.masterGain, t0);
        break;
      case 'ATOS_CHIME':
        this.playAtosChime(ctx, this.masterGain, t0);
        break;
      case 'RADIO_BEEP':
        this.playRadioBeep(ctx, this.masterGain, t0);
        break;
      case 'MISSION_ALERT':
        this.playMissionAlert(ctx, this.masterGain, t0);
        break;
      case 'MISSION_CLEAR':
        this.playMissionClear(ctx, this.masterGain, t0);
        break;
      case 'MISSION_FAIL':
        this.playMissionFail(ctx, this.masterGain, t0);
        break;
      case 'CROWD_WARNING':
        this.playCrowdWarning(ctx, this.masterGain, t0);
        break;
    }
  }

  private scheduleTone(
    ctx: AudioContext,
    dest: AudioNode,
    freq: number,
    type: OscillatorType,
    startTime: number,
    duration: number,
    peakGain: number,
    attack = 0.008,
    release = 0.03,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + Math.min(attack, duration * 0.4));
    const sustainEnd = Math.max(startTime + attack, startTime + duration - release);
    gain.gain.setValueAtTime(peakGain, sustainEnd);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  /** Crisp two-tone dispatch emergency alert */
  private playEmergencyAlarm(ctx: AudioContext, dest: AudioNode, t0: number): void {
    for (let i = 0; i < 2; i += 1) {
      const base = t0 + i * 0.36;
      this.scheduleTone(ctx, dest, 932, 'square', base, 0.14, 0.12, 0.006, 0.025);
      this.scheduleTone(ctx, dest, 698, 'square', base + 0.16, 0.16, 0.11, 0.006, 0.03);
    }
  }

  /** Authentic urgent JR protection radio beacon tone (pulsed ~2.2kHz/1.7kHz sweep) */
  private playProtectionRadio(ctx: AudioContext, dest: AudioNode, t0: number): void {
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1950, t0);
    filter.Q.setValueAtTime(2.5, t0);
    filter.connect(dest);

    for (let i = 0; i < 5; i += 1) {
      const base = t0 + i * 0.19;
      this.scheduleTone(ctx, filter, 2150, 'sawtooth', base, 0.085, 0.24, 0.004, 0.015);
      this.scheduleTone(ctx, filter, 1520, 'square', base + 0.09, 0.075, 0.18, 0.004, 0.015);
    }
  }

  /** Repeating amber wind warning tone */
  private playWindAlarm(ctx: AudioContext, dest: AudioNode, t0: number): void {
    for (let i = 0; i < 3; i += 1) {
      const base = t0 + i * 0.26;
      this.scheduleTone(ctx, dest, 622, 'triangle', base, 0.16, 0.22, 0.01, 0.04);
      this.scheduleTone(ctx, dest, 554, 'triangle', base, 0.16, 0.09, 0.01, 0.04);
    }
  }

  /** Subtle terminal confirmation beep */
  private playClickOk(ctx: AudioContext, dest: AudioNode, t0: number): void {
    this.scheduleTone(ctx, dest, 1280, 'sine', t0, 0.055, 0.12, 0.004, 0.02);
  }

  /** Clean 2-note interlocking route-lock chime */
  private playRouteLock(ctx: AudioContext, dest: AudioNode, t0: number): void {
    this.scheduleTone(ctx, dest, 659.25, 'triangle', t0, 0.09, 0.16, 0.006, 0.03);
    this.scheduleTone(ctx, dest, 987.77, 'sine', t0 + 0.075, 0.18, 0.15, 0.006, 0.08);
  }

  /** Low interlocking buzz warning on rejected command */
  private playBlockReject(ctx: AudioContext, dest: AudioNode, t0: number): void {
    this.scheduleTone(ctx, dest, 175, 'sawtooth', t0, 0.12, 0.14, 0.005, 0.025);
    this.scheduleTone(ctx, dest, 155, 'sawtooth', t0 + 0.14, 0.16, 0.14, 0.005, 0.035);
  }

  /** Warm soft JR-East-inspired melodic approach arpeggio */
  private playAtosChime(ctx: AudioContext, dest: AudioNode, t0: number): void {
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 - E5 - G5 - C6
    notes.forEach((freq, idx) => {
      this.scheduleTone(ctx, dest, freq, 'sine', t0 + idx * 0.095, 0.34, 0.13, 0.012, 0.18);
      this.scheduleTone(ctx, dest, freq * 2, 'triangle', t0 + idx * 0.095, 0.18, 0.035, 0.01, 0.09);
    });
  }

  /** Subtle VHF squelch chirp */
  private playRadioBeep(ctx: AudioContext, dest: AudioNode, t0: number): void {
    const noise = ctx.createBufferSource();
    noise.buffer = this.getNoiseBuffer(ctx);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(1750, t0);
    bp.Q.setValueAtTime(1.8, t0);

    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t0);
    ng.gain.linearRampToValueAtTime(0.07, t0 + 0.01);
    ng.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.065);

    noise.connect(bp);
    bp.connect(ng);
    ng.connect(dest);
    noise.start(t0);
    noise.stop(t0 + 0.07);

    this.scheduleTone(ctx, dest, 1480, 'sine', t0 + 0.018, 0.045, 0.065, 0.003, 0.015);
  }

  /** Crisp 2-pulse mission dispatch request chime (D5 - A5 - D6) */
  private playMissionAlert(ctx: AudioContext, dest: AudioNode, t0: number): void {
    this.scheduleTone(ctx, dest, 587.33, 'triangle', t0, 0.11, 0.16, 0.006, 0.04);
    this.scheduleTone(ctx, dest, 880, 'sine', t0 + 0.11, 0.14, 0.17, 0.006, 0.05);
    this.scheduleTone(ctx, dest, 1174.66, 'sine', t0 + 0.24, 0.24, 0.14, 0.008, 0.12);
  }

  /** Bright JR-style mission cleared chord arpeggio (F5 - A5 - C6 - F6) */
  private playMissionClear(ctx: AudioContext, dest: AudioNode, t0: number): void {
    const notes = [698.46, 880, 1046.5, 1396.91];
    notes.forEach((freq, idx) => {
      this.scheduleTone(ctx, dest, freq, 'sine', t0 + idx * 0.075, 0.28, 0.14, 0.008, 0.14);
    });
  }

  /** Descending muted alert for expired/failed mission request */
  private playMissionFail(ctx: AudioContext, dest: AudioNode, t0: number): void {
    this.scheduleTone(ctx, dest, 440, 'triangle', t0, 0.16, 0.16, 0.008, 0.05);
    this.scheduleTone(ctx, dest, 349.23, 'sawtooth', t0 + 0.17, 0.26, 0.11, 0.008, 0.08);
  }

  /** Double amber pulse warning for platform crowding / entry restriction */
  private playCrowdWarning(ctx: AudioContext, dest: AudioNode, t0: number): void {
    for (let i = 0; i < 2; i += 1) {
      const base = t0 + i * 0.24;
      this.scheduleTone(ctx, dest, 740, 'triangle', base, 0.11, 0.18, 0.006, 0.035);
      this.scheduleTone(ctx, dest, 587.33, 'sine', base + 0.06, 0.12, 0.12, 0.006, 0.04);
    }
  }
}
