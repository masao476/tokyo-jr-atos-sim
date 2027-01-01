/**
 * TOKYO ATOS-23 — Upgraded Japanese Radio Speech Synthesizer (src/audio/radioVoice.ts)
 *
 * Features:
 * - Natural kanji-preserving railway speech formatter & strict voice tier gating via jpRailSpeech.ts
 * - Zero pitch-warping on Neural/High or distinct multi-cast voices (fixes robotic Web Speech intonation)
 * - 65ms PTT squelch lead-in before synthesis so squelch noise never clips the opening syllable
 * - Multi-voice casting across DISPATCH / DRIVER / CONDUCTOR / STATION / ATOS / EMERGENCY
 * - Clean 2-way Call & Response dialogue queue (`enqueueDialogue`) with handover pauses
 * - Optional opt-in local VOICEVOX / AivisSpeech engine bridge (OFF by default; zero unsolicited network calls)
 * - Persistent voice preferences via localStorage (safe no-op in Node/Vitest)
 */

import type { AudioEvent, SpeechQueueItem } from '../sim/types';
import {
  castVoicesByRole,
  classifyVoiceQualityTier,
  formatJapaneseRailSpeech,
  scoreJapaneseVoiceQuality,
  type VoiceQualityTier,
} from './jpRailSpeech';

export interface RadioVoiceSettings {
  enabled: boolean;
  volume: number;
  rate: number;
  supported: boolean;
  multiVoiceCasting: boolean;
  voicevoxEnabled: boolean;
  voicevoxBaseUrl: string;
  voicevoxRadioFilter: boolean;
  selectedVoiceName: string | null;
  selectedVoiceTier: VoiceQualityTier | null;
}

export interface RadioVoiceState {
  speaking: boolean;
  currentId: string | null;
  currentText: string | null;
  currentSpeakerRole: SpeechQueueItem['speakerRole'] | null;
}

export interface RadioDialogueTurn {
  speakerRole: SpeechQueueItem['speakerRole'];
  text: string;
  priority?: SpeechQueueItem['priority'];
  pauseAfterMs?: number;
  onBeforeSpeak?: () => void;
  onAfterSpeak?: () => void;
}

export interface VoicevoxTestResult {
  ok: boolean;
  speakerCount: number;
  sampleNames: string[];
  error?: string;
}

interface QueuedSpeech {
  item: SpeechQueueItem;
  pauseAfterMs?: number;
  onBeforeSpeak?: () => void;
  onAfterSpeak?: () => void;
}

interface RoleProsody {
  /** Ultra-gentle pitch offset used ONLY when falling back to a single STANDARD voice */
  standardFallbackPitch: number;
  rateFactor: number;
  voicevoxSpeakerId: number;
}

interface PersistedVoicePrefs {
  enabled?: boolean;
  rate?: number;
  multiVoiceCasting?: boolean;
  roleVoiceOverrides?: Partial<Record<SpeechQueueItem['speakerRole'], string>>;
  voicevoxEnabled?: boolean;
  voicevoxBaseUrl?: string;
  voicevoxRadioFilter?: boolean;
}

const VOICE_PREFS_STORAGE_KEY = 'tokyo-atos-23-voice-settings-v1';
const MAX_QUEUE_SIZE = 6;
const MIN_RATE = 0.8;
const MAX_RATE = 1.5;
const UTTERANCE_MIN_RATE = 0.5;
const UTTERANCE_MAX_RATE = 2.0;
const PTT_LEAD_IN_MS = 65;

const ROLE_PROSODY: Record<SpeechQueueItem['speakerRole'], RoleProsody> = {
  EMERGENCY: { standardFallbackPitch: 1.02, rateFactor: 1.04, voicevoxSpeakerId: 2 },
  STATION: { standardFallbackPitch: 1.01, rateFactor: 1.0, voicevoxSpeakerId: 8 },
  DRIVER: { standardFallbackPitch: 0.98, rateFactor: 1.01, voicevoxSpeakerId: 13 },
  CONDUCTOR: { standardFallbackPitch: 1.02, rateFactor: 1.01, voicevoxSpeakerId: 10 },
  ATOS: { standardFallbackPitch: 1.01, rateFactor: 0.97, voicevoxSpeakerId: 2 },
  DISPATCH: { standardFallbackPitch: 0.99, rateFactor: 1.0, voicevoxSpeakerId: 11 },
};

const PRIORITY_RANK: Record<SpeechQueueItem['priority'], number> = {
  EMERGENCY: 3,
  HIGH: 2,
  NORMAL: 1,
};

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function getSpeechSynthesisApi(): SpeechSynthesis | null {
  if (typeof window === 'undefined') return null;
  if (typeof SpeechSynthesisUtterance === 'undefined') return null;
  const synth = window.speechSynthesis;
  if (
    !synth ||
    typeof synth.speak !== 'function' ||
    typeof synth.cancel !== 'function' ||
    typeof synth.getVoices !== 'function'
  ) {
    return null;
  }
  return synth;
}

function sanitizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function loadVoicePrefs(): PersistedVoicePrefs {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(VOICE_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as PersistedVoicePrefs;
  } catch {
    return {};
  }
}

function saveVoicePrefs(prefs: PersistedVoicePrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(VOICE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or restricted environments
  }
}

export class AtosRadioVoice {
  private synth: SpeechSynthesis | null = null;
  private voicesByUri = new Map<string, SpeechSynthesisVoice>();
  private selectedVoice: SpeechSynthesisVoice | null = null;
  private selectedVoiceTier: VoiceQualityTier | null = null;
  private roleCastUris: Record<SpeechQueueItem['speakerRole'], string | null> = {
    DISPATCH: null,
    DRIVER: null,
    CONDUCTOR: null,
    STATION: null,
    ATOS: null,
    EMERGENCY: null,
  };
  private roleVoiceOverrides: Partial<Record<SpeechQueueItem['speakerRole'], string>> = {};
  private multiVoiceCasting = true;

  private voicevoxEnabled = false;
  private voicevoxBaseUrl = 'http://127.0.0.1:50021';
  private voicevoxRadioFilter = true;
  private audioCtx: AudioContext | null = null;
  private activeBufferSrc: AudioBufferSourceNode | null = null;

  private enabled = true;
  private volume = 0.85;
  private rate = 1.0;
  private speedMultiplier = 1;
  private queue: QueuedSpeech[] = [];
  private currentPriority: SpeechQueueItem['priority'] | null = null;
  private currentId: string | null = null;
  private currentText: string | null = null;
  private currentSpeakerRole: SpeechQueueItem['speakerRole'] | null = null;
  private speaking = false;
  private activeToken = 0;
  private manualSeq = 0;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private leadInTimer: ReturnType<typeof setTimeout> | null = null;
  private voicesListenerAttached = false;
  private stateListener: ((s: RadioVoiceState) => void) | null = null;

  private readonly handleVoicesChanged = (): void => {
    this.refreshVoice();
  };

  constructor() {
    this.hydratePrefs();
    this.ensureSynth();
  }

  private hydratePrefs(): void {
    const prefs = loadVoicePrefs();
    if (typeof prefs.enabled === 'boolean') this.enabled = prefs.enabled;
    if (typeof prefs.rate === 'number') this.rate = clamp(prefs.rate, MIN_RATE, MAX_RATE, 1.0);
    if (typeof prefs.multiVoiceCasting === 'boolean') {
      this.multiVoiceCasting = prefs.multiVoiceCasting;
    }
    if (prefs.roleVoiceOverrides && typeof prefs.roleVoiceOverrides === 'object') {
      this.roleVoiceOverrides = { ...prefs.roleVoiceOverrides };
    }
    if (typeof prefs.voicevoxEnabled === 'boolean') {
      this.voicevoxEnabled = prefs.voicevoxEnabled;
    }
    if (typeof prefs.voicevoxBaseUrl === 'string' && prefs.voicevoxBaseUrl.trim()) {
      this.voicevoxBaseUrl = prefs.voicevoxBaseUrl.trim().replace(/\/+$/, '');
    }
    if (typeof prefs.voicevoxRadioFilter === 'boolean') {
      this.voicevoxRadioFilter = prefs.voicevoxRadioFilter;
    }
  }

  private persistPrefs(): void {
    saveVoicePrefs({
      enabled: this.enabled,
      rate: this.rate,
      multiVoiceCasting: this.multiVoiceCasting,
      roleVoiceOverrides: this.roleVoiceOverrides,
      voicevoxEnabled: this.voicevoxEnabled,
      voicevoxBaseUrl: this.voicevoxBaseUrl,
      voicevoxRadioFilter: this.voicevoxRadioFilter,
    });
  }

  setStateListener(listener: ((s: RadioVoiceState) => void) | null): void {
    this.stateListener = listener;
    this.notifyState();
  }

  private notifyState(): void {
    if (!this.stateListener) return;
    try {
      this.stateListener({
        speaking: this.speaking,
        currentId: this.currentId,
        currentText: this.currentText,
        currentSpeakerRole: this.currentSpeakerRole,
      });
    } catch {
      // Ignore UI callback errors
    }
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer !== null) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
  }

  private clearLeadInTimer(): void {
    if (this.leadInTimer !== null) {
      clearTimeout(this.leadInTimer);
      this.leadInTimer = null;
    }
  }

  private ensureSynth(): SpeechSynthesis | null {
    if (this.synth) return this.synth;
    const synth = getSpeechSynthesisApi();
    if (!synth) return null;
    this.synth = synth;
    this.attachVoicesListener(synth);
    this.refreshVoice();
    return synth;
  }

  private attachVoicesListener(synth: SpeechSynthesis): void {
    if (this.voicesListenerAttached) return;
    try {
      if (typeof synth.addEventListener === 'function') {
        synth.addEventListener('voiceschanged', this.handleVoicesChanged);
        this.voicesListenerAttached = true;
      } else {
        synth.onvoiceschanged = this.handleVoicesChanged;
        this.voicesListenerAttached = true;
      }
    } catch {
      // Ignore restricted environments
    }
  }

  private refreshVoice(): void {
    const synth = this.synth;
    if (!synth) {
      this.selectedVoice = null;
      this.selectedVoiceTier = null;
      this.voicesByUri.clear();
      return;
    }

    let voices: SpeechSynthesisVoice[] = [];
    try {
      voices = synth.getVoices();
    } catch {
      voices = [];
    }

    this.voicesByUri.clear();
    let best: SpeechSynthesisVoice | null = null;
    let bestScore = 0;
    let bestTier: VoiceQualityTier | null = null;
    for (const v of voices) {
      this.voicesByUri.set(v.voiceURI, v);
      const desc = {
        voiceURI: v.voiceURI,
        name: v.name,
        lang: v.lang,
        default: v.default,
        localService: v.localService,
      };
      const score = scoreJapaneseVoiceQuality(desc);
      if (score > bestScore) {
        best = v;
        bestScore = score;
        bestTier = classifyVoiceQualityTier(desc);
      }
    }
    this.selectedVoice = best;
    this.selectedVoiceTier = bestTier;
    this.roleCastUris = castVoicesByRole(
      voices.map((v) => ({
        voiceURI: v.voiceURI,
        name: v.name,
        lang: v.lang,
        default: v.default,
        localService: v.localService,
      })),
    );
  }

  getAvailableJapaneseVoices(): Array<{
    voiceURI: string;
    name: string;
    lang: string;
    qualityScore: number;
    tier: VoiceQualityTier;
  }> {
    this.ensureSynth();
    this.refreshVoice();
    const out: Array<{
      voiceURI: string;
      name: string;
      lang: string;
      qualityScore: number;
      tier: VoiceQualityTier;
    }> = [];
    for (const v of this.voicesByUri.values()) {
      const desc = {
        voiceURI: v.voiceURI,
        name: v.name,
        lang: v.lang,
        default: v.default,
        localService: v.localService,
      };
      const q = scoreJapaneseVoiceQuality(desc);
      if (q > 0) {
        out.push({
          voiceURI: v.voiceURI,
          name: v.name,
          lang: v.lang,
          qualityScore: q,
          tier: classifyVoiceQualityTier(desc),
        });
      }
    }
    out.sort((a, b) => b.qualityScore - a.qualityScore);
    return out;
  }

  getResolvedRoleVoices(): Record<SpeechQueueItem['speakerRole'], string | null> {
    this.ensureSynth();
    return {
      DISPATCH: this.resolveVoiceForRole('DISPATCH')?.voiceURI ?? null,
      DRIVER: this.resolveVoiceForRole('DRIVER')?.voiceURI ?? null,
      CONDUCTOR: this.resolveVoiceForRole('CONDUCTOR')?.voiceURI ?? null,
      STATION: this.resolveVoiceForRole('STATION')?.voiceURI ?? null,
      ATOS: this.resolveVoiceForRole('ATOS')?.voiceURI ?? null,
      EMERGENCY: this.resolveVoiceForRole('EMERGENCY')?.voiceURI ?? null,
    };
  }

  setMultiVoiceCasting(enabled: boolean): void {
    this.multiVoiceCasting = enabled;
    this.persistPrefs();
  }

  setRoleVoiceOverride(role: SpeechQueueItem['speakerRole'], voiceURI: string | null): void {
    if (!voiceURI) {
      delete this.roleVoiceOverrides[role];
    } else {
      this.roleVoiceOverrides[role] = voiceURI;
    }
    this.persistPrefs();
  }

  getRoleVoiceOverrides(): Partial<Record<SpeechQueueItem['speakerRole'], string>> {
    return { ...this.roleVoiceOverrides };
  }

  /** Opt-in local VOICEVOX / AivisSpeech synthesis bridge (OFF by default). */
  setVoicevoxConfig(config: { enabled: boolean; baseUrl?: string; radioFilter?: boolean }): void {
    this.voicevoxEnabled = Boolean(config.enabled);
    if (config.baseUrl) {
      this.voicevoxBaseUrl = config.baseUrl.trim().replace(/\/+$/, '');
    }
    if (typeof config.radioFilter === 'boolean') {
      this.voicevoxRadioFilter = config.radioFilter;
    }
    this.persistPrefs();
  }

  /** Explicitly tests connection to user-configured local VOICEVOX/AivisSpeech server. */
  async testVoicevoxConnection(): Promise<VoicevoxTestResult> {
    if (typeof fetch !== 'function') {
      return { ok: false, speakerCount: 0, sampleNames: [], error: 'fetch非対応環境です。' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${this.voicevoxBaseUrl}/speakers`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          speakerCount: 0,
          sampleNames: [],
          error: `応答エラー (HTTP ${res.status})`,
        };
      }
      const data: unknown = await res.json();
      if (!Array.isArray(data)) {
        return {
          ok: false,
          speakerCount: 0,
          sampleNames: [],
          error: 'スピーカー一覧の形式が不正です。',
        };
      }
      const sampleNames = data
        .slice(0, 3)
        .map((s) => (s && typeof s === 'object' && 'name' in s ? String((s as { name: unknown }).name) : ''))
        .filter(Boolean);
      return {
        ok: true,
        speakerCount: data.length,
        sampleNames,
      };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        speakerCount: 0,
        sampleNames: [],
        error: isAbort ? 'タイムアウト（未起動）' : '接続できません（未起動またはCORS設定）',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private resolveVoiceForRole(role: SpeechQueueItem['speakerRole']): SpeechSynthesisVoice | null {
    const manualUri = this.roleVoiceOverrides[role];
    if (manualUri && this.voicesByUri.has(manualUri)) {
      return this.voicesByUri.get(manualUri) ?? null;
    }
    if (this.multiVoiceCasting) {
      const castUri = this.roleCastUris[role];
      if (castUri && this.voicesByUri.has(castUri)) {
        return this.voicesByUri.get(castUri) ?? null;
      }
    }
    return this.selectedVoice;
  }

  private isDistinctMultiCast(): boolean {
    const uris = new Set<string>();
    const roles: SpeechQueueItem['speakerRole'][] = [
      'DISPATCH',
      'DRIVER',
      'CONDUCTOR',
      'STATION',
      'ATOS',
    ];
    for (const r of roles) {
      const uri = this.resolveVoiceForRole(r)?.voiceURI;
      if (uri) uris.add(uri);
    }
    return uris.size >= 2;
  }

  private stopVoicevoxBuffer(): void {
    const src = this.activeBufferSrc;
    this.activeBufferSrc = null;
    if (!src) return;
    try {
      src.stop();
    } catch {
      // Safe no-op
    }
  }

  private async trySpeakWithVoicevox(
    spokenText: string,
    role: SpeechQueueItem['speakerRole'],
    token: number,
  ): Promise<boolean> {
    if (!this.voicevoxEnabled || typeof fetch !== 'function' || typeof window === 'undefined') {
      return false;
    }
    const prosody = ROLE_PROSODY[role] ?? ROLE_PROSODY.DISPATCH;
    try {
      const queryUrl = `${this.voicevoxBaseUrl}/audio_query?text=${encodeURIComponent(spokenText)}&speaker=${prosody.voicevoxSpeakerId}`;
      const qRes = await fetch(queryUrl, { method: 'POST' });
      if (!qRes.ok || token !== this.activeToken) return false;
      const queryJson = (await qRes.json()) as Record<string, unknown>;
      queryJson.speedScale = clamp(this.rate * prosody.rateFactor, 0.7, 1.5, 1.0);
      queryJson.intonationScale = 1.05;
      queryJson.prePhonemeLength = 0.08;
      queryJson.postPhonemeLength = 0.12;

      const synUrl = `${this.voicevoxBaseUrl}/synthesis?speaker=${prosody.voicevoxSpeakerId}`;
      const sRes = await fetch(synUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(queryJson),
      });
      if (!sRes.ok || token !== this.activeToken) return false;
      const wav = await sRes.arrayBuffer();
      if (token !== this.activeToken) return false;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return false;
      if (!this.audioCtx) {
        this.audioCtx = new AudioCtx();
      }
      const ctx = this.audioCtx;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      const decoded = await ctx.decodeAudioData(wav.slice(0));
      if (token !== this.activeToken) return false;

      return await new Promise<boolean>((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = decoded;

        const gain = ctx.createGain();
        gain.gain.value = clamp(this.volume, 0, 1, 0.85);

        if (this.voicevoxRadioFilter) {
          // Authentic VHF radio bandpass EQ (320Hz - 3100Hz)
          const hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = 320;
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = 3100;
          src.connect(hp);
          hp.connect(lp);
          lp.connect(gain);
        } else {
          src.connect(gain);
        }
        gain.connect(ctx.destination);

        this.activeBufferSrc = src;
        src.onended = () => {
          if (this.activeBufferSrc === src) this.activeBufferSrc = null;
          resolve(true);
        };
        src.start();
      });
    } catch {
      return false;
    }
  }

  private reconcileSpeakingState(synth: SpeechSynthesis): void {
    if (
      this.speaking &&
      !this.leadInTimer &&
      !this.activeBufferSrc &&
      !synth.speaking &&
      !synth.pending
    ) {
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.currentSpeakerRole = null;
      this.notifyState();
    }
  }

  private dropOverflowFor(incomingPriority: SpeechQueueItem['priority']): boolean {
    if (this.queue.length < MAX_QUEUE_SIZE) return true;

    if (incomingPriority === 'EMERGENCY') {
      const nonEmergencyIdx = this.queue.findIndex((q) => q.item.priority !== 'EMERGENCY');
      if (nonEmergencyIdx >= 0) {
        this.queue.splice(nonEmergencyIdx, 1);
      } else {
        this.queue.shift();
      }
      return true;
    }

    const oldestNormalIdx = this.queue.findIndex((q) => q.item.priority === 'NORMAL');
    if (oldestNormalIdx >= 0) {
      this.queue.splice(oldestNormalIdx, 1);
      return true;
    }

    if (incomingPriority === 'HIGH') {
      const oldestHighIdx = this.queue.findIndex((q) => q.item.priority === 'HIGH');
      if (oldestHighIdx >= 0) {
        this.queue.splice(oldestHighIdx, 1);
        return true;
      }
    }
    return false;
  }

  private insertByPriority(entry: QueuedSpeech): void {
    const incomingRank = PRIORITY_RANK[entry.item.priority];
    const insertIdx = this.queue.findIndex(
      (q) => PRIORITY_RANK[q.item.priority] < incomingRank,
    );
    if (insertIdx === -1) {
      this.queue.push(entry);
    } else {
      this.queue.splice(insertIdx, 0, entry);
    }
  }

  private preemptSynth(synth: SpeechSynthesis | null): void {
    this.clearPauseTimer();
    this.clearLeadInTimer();
    this.activeToken += 1;
    this.stopVoicevoxBuffer();
    this.speaking = false;
    this.currentPriority = null;
    this.currentId = null;
    this.currentText = null;
    this.currentSpeakerRole = null;
    this.notifyState();
    if (!synth) return;
    try {
      synth.cancel();
    } catch {
      // Ignore cancel errors
    }
  }

  private speakEntry(entry: QueuedSpeech, synth: SpeechSynthesis | null): void {
    const displayCleaned = sanitizeText(entry.item.text);
    const spokenText = formatJapaneseRailSpeech(displayCleaned);
    if (!displayCleaned || !spokenText || !this.enabled || this.volume <= 0.001) {
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.currentSpeakerRole = null;
      this.notifyState();
      this.pumpNext();
      return;
    }

    const token = ++this.activeToken;
    this.speaking = true;
    this.currentPriority = entry.item.priority;
    this.currentId = entry.item.id || null;
    this.currentText = displayCleaned;
    this.currentSpeakerRole = entry.item.speakerRole;
    this.notifyState();

    let settled = false;
    const handleComplete = (endedCleanly: boolean): void => {
      if (settled || token !== this.activeToken) return;
      settled = true;
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.currentSpeakerRole = null;
      this.notifyState();
      if (endedCleanly && entry.onAfterSpeak) {
        try {
          entry.onAfterSpeak();
        } catch {
          // Never block subsequent radio transmissions
        }
      }
      if (token === this.activeToken) {
        const gap = endedCleanly ? (entry.pauseAfterMs ?? 0) : 0;
        if (gap > 0 && this.queue.length > 0) {
          this.clearPauseTimer();
          this.pauseTimer = setTimeout(() => {
            this.pauseTimer = null;
            if (token === this.activeToken) {
              this.pumpNext();
            }
          }, gap);
        } else {
          this.pumpNext();
        }
      }
    };

    if (entry.onBeforeSpeak) {
      try {
        entry.onBeforeSpeak();
      } catch {
        // Never block speech playback
      }
    }

    const beginSynthesis = (): void => {
      if (token !== this.activeToken || settled) return;

      // Optional VOICEVOX / AivisSpeech path (only when user explicitly turned it on)
      if (this.voicevoxEnabled) {
        void this.trySpeakWithVoicevox(spokenText, entry.item.speakerRole, token).then((ok) => {
          if (token !== this.activeToken || settled) return;
          if (ok) {
            handleComplete(true);
          } else if (synth) {
            this.speakViaWebSpeech(spokenText, entry.item.speakerRole, synth, handleComplete);
          } else {
            handleComplete(false);
          }
        });
        return;
      }

      if (!synth) {
        handleComplete(false);
        return;
      }
      this.speakViaWebSpeech(spokenText, entry.item.speakerRole, synth, handleComplete);
    };

    // Wait 65ms after PTT/squelch cue so the opening syllable is never clipped
    if (entry.onBeforeSpeak) {
      this.clearLeadInTimer();
      this.leadInTimer = setTimeout(() => {
        this.leadInTimer = null;
        beginSynthesis();
      }, PTT_LEAD_IN_MS);
    } else {
      beginSynthesis();
    }
  }

  private speakViaWebSpeech(
    spokenText: string,
    role: SpeechQueueItem['speakerRole'],
    synth: SpeechSynthesis,
    onDone: (endedCleanly: boolean) => void,
  ): void {
    if (!this.selectedVoice) {
      this.refreshVoice();
    }

    let utterance: SpeechSynthesisUtterance;
    try {
      utterance = new SpeechSynthesisUtterance(spokenText);
    } catch {
      onDone(false);
      return;
    }

    const prosody = ROLE_PROSODY[role] ?? ROLE_PROSODY.DISPATCH;
    const voice = this.resolveVoiceForRole(role);
    const roleTier = voice
      ? classifyVoiceQualityTier({
          voiceURI: voice.voiceURI,
          name: voice.name,
          lang: voice.lang,
          default: voice.default,
          localService: voice.localService,
        })
      : 'STANDARD';

    utterance.lang = 'ja-JP';
    if (voice) {
      utterance.voice = voice;
    }

    // Keep pitch strictly at native 1.0 on NEURAL/HIGH voices or multi-cast voices
    // so Web Speech never introduces robotic formant distortion.
    const keepNativePitch = roleTier !== 'STANDARD' || this.isDistinctMultiCast();
    utterance.pitch = keepNativePitch ? 1.0 : prosody.standardFallbackPitch;
    utterance.rate = clamp(
      this.rate * prosody.rateFactor,
      UTTERANCE_MIN_RATE,
      UTTERANCE_MAX_RATE,
      1.0,
    );
    utterance.volume = clamp(this.volume, 0, 1, 0.85);
    utterance.onend = () => onDone(true);
    utterance.onerror = () => onDone(false);

    try {
      synth.speak(utterance);
    } catch {
      onDone(false);
    }
  }

  private pumpNext(): void {
    if (!this.enabled || this.volume <= 0.001 || this.speaking) return;
    const synth = this.ensureSynth();
    if (synth) {
      this.reconcileSpeakingState(synth);
    }
    if (this.speaking) return;

    const next = this.queue.shift();
    if (!next) return;
    this.speakEntry(next, synth);
  }

  isSupported(): boolean {
    return this.ensureSynth() !== null || this.voicevoxEnabled;
  }

  setSpeedMultiplier(mult: number): void {
    const nextMult = Number.isFinite(mult) && mult >= 0 ? mult : 1;
    this.speedMultiplier = nextMult;
    if (this.speedMultiplier >= 10) {
      this.queue = this.queue.filter((q) => q.item.priority !== 'NORMAL');
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.cancelAll();
    }
    this.persistPrefs();
  }

  setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1, this.volume);
    if (this.volume <= 0.001) {
      this.cancelAll();
    }
  }

  setRate(rate: number): void {
    this.rate = clamp(rate, MIN_RATE, MAX_RATE, this.rate);
    this.persistPrefs();
  }

  cancelAll(): void {
    this.clearPauseTimer();
    this.clearLeadInTimer();
    this.activeToken += 1;
    this.stopVoicevoxBuffer();
    this.queue = [];
    this.speaking = false;
    this.currentPriority = null;
    this.currentId = null;
    this.currentText = null;
    this.currentSpeakerRole = null;
    this.notifyState();
    const synth = this.synth;
    if (!synth) return;
    try {
      synth.cancel();
    } catch {
      // Safe no-op
    }
  }

  getSettings(): RadioVoiceSettings {
    return {
      enabled: this.enabled,
      volume: this.volume,
      rate: this.rate,
      supported: this.isSupported(),
      multiVoiceCasting: this.multiVoiceCasting,
      voicevoxEnabled: this.voicevoxEnabled,
      voicevoxBaseUrl: this.voicevoxBaseUrl,
      voicevoxRadioFilter: this.voicevoxRadioFilter,
      selectedVoiceName: this.selectedVoice?.name ?? null,
      selectedVoiceTier: this.selectedVoiceTier,
    };
  }

  enqueue(
    item: SpeechQueueItem,
    onBeforeSpeak?: () => void,
    simSpeedMultiplier?: number,
    onAfterSpeak?: () => void,
  ): void {
    if (simSpeedMultiplier !== undefined) {
      this.setSpeedMultiplier(simSpeedMultiplier);
    }
    if (!this.enabled || this.volume <= 0.001) return;
    const synth = this.ensureSynth();
    if (!synth && !this.voicevoxEnabled) return;

    const cleaned = sanitizeText(item.text);
    if (!cleaned) return;

    if (item.priority === 'NORMAL' && this.speedMultiplier >= 10) {
      return;
    }

    if (synth) {
      this.reconcileSpeakingState(synth);
    }

    if (item.id) {
      if (this.currentId === item.id) return;
      if (this.queue.some((q) => q.item.id === item.id)) return;
    }

    const entry: QueuedSpeech = {
      item: { ...item, text: cleaned },
      onBeforeSpeak,
      onAfterSpeak,
    };

    if (item.priority === 'EMERGENCY') {
      this.queue = this.queue.filter((q) => q.item.priority === 'EMERGENCY');
      if (this.speaking && this.currentPriority !== 'EMERGENCY') {
        this.preemptSynth(synth);
        this.speakEntry(entry, synth);
        return;
      }
      if (!this.speaking) {
        this.speakEntry(entry, synth);
        return;
      }
      this.dropOverflowFor('EMERGENCY');
      this.insertByPriority(entry);
      return;
    }

    if (!this.speaking) {
      this.speakEntry(entry, synth);
      return;
    }

    if (!this.dropOverflowFor(item.priority)) {
      return;
    }
    this.insertByPriority(entry);
  }

  /**
   * Queues a multi-turn radio dialogue (e.g. Dispatcher command -> Driver readback)
   * with natural handover pauses between turns.
   */
  enqueueDialogue(turns: RadioDialogueTurn[]): void {
    if (!this.enabled || this.volume <= 0.001 || turns.length === 0) return;
    const synth = this.ensureSynth();
    if (!synth && !this.voicevoxEnabled) return;

    if (synth) {
      this.reconcileSpeakingState(synth);
    }

    const entries: QueuedSpeech[] = [];
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i];
      const cleaned = sanitizeText(turn.text);
      if (!cleaned) continue;
      this.manualSeq += 1;
      entries.push({
        item: {
          id: `dlg-${this.manualSeq}`,
          category: turn.speakerRole === 'EMERGENCY' ? 'EMERGENCY' : 'DISPATCH',
          priority: turn.priority ?? (turn.speakerRole === 'EMERGENCY' ? 'EMERGENCY' : 'HIGH'),
          speakerRole: turn.speakerRole,
          text: cleaned,
          simTimeSec: 0,
        },
        pauseAfterMs: turn.pauseAfterMs ?? (i < turns.length - 1 ? 300 : 0),
        onBeforeSpeak: turn.onBeforeSpeak,
        onAfterSpeak: turn.onAfterSpeak,
      });
    }
    if (entries.length === 0) return;

    const first = entries[0];
    if (!this.speaking) {
      for (let i = 1; i < entries.length; i += 1) {
        if (this.queue.length >= MAX_QUEUE_SIZE) this.queue.shift();
        this.queue.push(entries[i]);
      }
      this.speakEntry(first, synth);
      return;
    }

    for (const e of entries) {
      if (this.queue.length >= MAX_QUEUE_SIZE) {
        const dropIdx = this.queue.findIndex((q) => q.item.priority === 'NORMAL');
        if (dropIdx >= 0) this.queue.splice(dropIdx, 1);
        else this.queue.shift();
      }
      this.queue.push(e);
    }
  }

  /** Previews a realistic, natural 2-way Dispatcher <-> Driver exchange */
  speakCallResponseTest(onCue?: (cue: AudioEvent) => void): void {
    this.cancelAll();
    this.enqueueDialogue([
      {
        speakerRole: 'DISPATCH',
        text: '104G、新宿15番線、発車よろしいです。',
        pauseAfterMs: 320,
        onBeforeSpeak: () => onCue?.('RADIO_SQUELCH_IN'),
        onAfterSpeak: () => onCue?.('RADIO_ROGER_BEEP'),
      },
      {
        speakerRole: 'DRIVER',
        text: '104G了解、出発進行。ドアを閉めます。',
        onBeforeSpeak: () => onCue?.('RADIO_SQUELCH_IN'),
        onAfterSpeak: () => onCue?.('RADIO_SQUELCH_OUT'),
      },
    ]);
  }

  speakNow(
    text: string,
    role: SpeechQueueItem['speakerRole'] = 'DISPATCH',
    onBeforeSpeak?: () => void,
    onAfterSpeak?: () => void,
  ): void {
    if (!this.enabled || this.volume <= 0.001) return;
    const synth = this.ensureSynth();
    if (!synth && !this.voicevoxEnabled) return;

    const cleaned = sanitizeText(text);
    if (!cleaned) return;

    this.manualSeq += 1;
    const priority: SpeechQueueItem['priority'] =
      role === 'EMERGENCY' ? 'EMERGENCY' : 'HIGH';
    const entry: QueuedSpeech = {
      item: {
        id: `manual-${this.manualSeq}`,
        category: role === 'EMERGENCY' ? 'EMERGENCY' : 'DISPATCH',
        priority,
        speakerRole: role,
        text: cleaned,
        simTimeSec: 0,
      },
      onBeforeSpeak,
      onAfterSpeak,
    };

    this.queue = this.queue.filter((q) => q.item.priority === 'EMERGENCY');
    this.preemptSynth(synth);
    this.speakEntry(entry, synth);
  }

  dispose(): void {
    this.cancelAll();
    const synth = this.synth;
    if (synth && this.voicesListenerAttached) {
      try {
        if (typeof synth.removeEventListener === 'function') {
          synth.removeEventListener('voiceschanged', this.handleVoicesChanged);
        } else if (synth.onvoiceschanged === this.handleVoicesChanged) {
          synth.onvoiceschanged = null;
        }
      } catch {
        // Ignore cleanup errors
      }
      this.voicesListenerAttached = false;
    }
  }
}
