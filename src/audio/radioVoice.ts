/**
 * TOKYO ATOS-23 — Japanese Radio Speech Synthesizer (src/audio/radioVoice.ts)
 *
 * Web Speech API (ja-JP) wrapper for ATOS control-room announcements, station
 * reports, driver radio calls, and dispatch mission alerts.
 * Zero external audio URLs; safe no-op in Node/Vitest or unsupported browsers.
 */

import type { SpeechQueueItem } from '../sim/types';

export interface RadioVoiceSettings {
  enabled: boolean;
  volume: number;
  rate: number;
  supported: boolean;
}

interface QueuedSpeech {
  item: SpeechQueueItem;
  onBeforeSpeak?: () => void;
  onAfterSpeak?: () => void;
}

interface RoleProsody {
  pitch: number;
  rateFactor: number;
}

const MAX_QUEUE_SIZE = 3;
const MIN_RATE = 0.8;
const MAX_RATE = 1.5;
const UTTERANCE_MIN_RATE = 0.5;
const UTTERANCE_MAX_RATE = 2.0;

const ROLE_PROSODY: Record<SpeechQueueItem['speakerRole'], RoleProsody> = {
  EMERGENCY: { pitch: 1.08, rateFactor: 1.1 },
  STATION: { pitch: 1.0, rateFactor: 1.02 },
  DRIVER: { pitch: 0.92, rateFactor: 1.0 },
  CONDUCTOR: { pitch: 1.07, rateFactor: 1.04 },
  ATOS: { pitch: 1.05, rateFactor: 0.95 },
  DISPATCH: { pitch: 0.96, rateFactor: 1.0 },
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

function normalizeLang(lang: string): string {
  return lang.toLowerCase().replace(/_/g, '-');
}

function scoreJapaneseVoice(voice: SpeechSynthesisVoice): number {
  const lang = normalizeLang(voice.lang || '');
  let score = 0;
  if (lang === 'ja-jp') {
    score = 100;
  } else if (lang.startsWith('ja')) {
    score = 50;
  } else {
    return 0;
  }
  if (voice.default) score += 5;
  if (voice.localService) score += 2;
  return score;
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

export class AtosRadioVoice {
  private synth: SpeechSynthesis | null = null;
  private selectedVoice: SpeechSynthesisVoice | null = null;
  private enabled = true;
  private volume = 0.85;
  private rate = 1.0;
  private speedMultiplier = 1;
  private queue: QueuedSpeech[] = [];
  private currentPriority: SpeechQueueItem['priority'] | null = null;
  private currentId: string | null = null;
  private currentText: string | null = null;
  private speaking = false;
  private activeToken = 0;
  private manualSeq = 0;
  private voicesListenerAttached = false;
  private stateListener:
    | ((s: { speaking: boolean; currentId: string | null; currentText: string | null }) => void)
    | null = null;
  private readonly handleVoicesChanged = (): void => {
    this.refreshVoice();
  };

  constructor() {
    this.ensureSynth();
  }

  setStateListener(
    listener:
      | ((s: { speaking: boolean; currentId: string | null; currentText: string | null }) => void)
      | null,
  ): void {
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
      });
    } catch {
      // Ignore UI callback errors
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
      // Ignore environments with read-only speechSynthesis events
    }
  }

  private refreshVoice(): void {
    const synth = this.synth;
    if (!synth) {
      this.selectedVoice = null;
      return;
    }

    let voices: SpeechSynthesisVoice[] = [];
    try {
      voices = synth.getVoices();
    } catch {
      voices = [];
    }

    let best: SpeechSynthesisVoice | null = null;
    let bestScore = 0;
    for (const voice of voices) {
      const score = scoreJapaneseVoice(voice);
      if (score > bestScore) {
        best = voice;
        bestScore = score;
      }
    }
    this.selectedVoice = best;
  }

  private reconcileSpeakingState(synth: SpeechSynthesis): void {
    // Recover if a browser dropped the utterance end callback (e.g., background tab)
    if (this.speaking && !synth.speaking && !synth.pending) {
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.notifyState();
    }
  }

  private dropOverflowFor(incomingPriority: SpeechQueueItem['priority']): boolean {
    if (this.queue.length < MAX_QUEUE_SIZE) return true;

    if (incomingPriority === 'EMERGENCY') {
      // Prefer dropping non-emergency items first; if all are emergency, drop oldest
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

  private preemptSynth(synth: SpeechSynthesis): void {
    this.activeToken += 1;
    this.speaking = false;
    this.currentPriority = null;
    this.currentId = null;
    this.currentText = null;
    this.notifyState();
    try {
      synth.cancel();
    } catch {
      // Ignore cancel errors in restricted browser sandboxes
    }
  }

  private speakEntry(entry: QueuedSpeech, synth: SpeechSynthesis): void {
    const cleaned = sanitizeText(entry.item.text);
    if (!cleaned || !this.enabled || this.volume <= 0.001) {
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.notifyState();
      this.pumpNext();
      return;
    }

    if (!this.selectedVoice) {
      this.refreshVoice();
    }

    let utterance: SpeechSynthesisUtterance;
    try {
      utterance = new SpeechSynthesisUtterance(cleaned);
    } catch {
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.notifyState();
      return;
    }

    const prosody = ROLE_PROSODY[entry.item.speakerRole] ?? ROLE_PROSODY.DISPATCH;
    utterance.lang = 'ja-JP';
    if (this.selectedVoice) {
      utterance.voice = this.selectedVoice;
    }
    utterance.pitch = prosody.pitch;
    utterance.rate = clamp(
      this.rate * prosody.rateFactor,
      UTTERANCE_MIN_RATE,
      UTTERANCE_MAX_RATE,
      1.0,
    );
    utterance.volume = clamp(this.volume, 0, 1, 0.85);

    const token = ++this.activeToken;
    this.speaking = true;
    this.currentPriority = entry.item.priority;
    this.currentId = entry.item.id || null;
    this.currentText = cleaned;
    this.notifyState();

    let settled = false;

    const handleComplete = (endedCleanly: boolean): void => {
      if (settled || token !== this.activeToken) return;
      settled = true;
      this.speaking = false;
      this.currentPriority = null;
      this.currentId = null;
      this.currentText = null;
      this.notifyState();
      if (endedCleanly && entry.onAfterSpeak) {
        try {
          entry.onAfterSpeak();
        } catch {
          // Never allow squelch-out callback errors to disrupt subsequent speech
        }
      }
      if (token === this.activeToken) {
        this.pumpNext();
      }
    };

    utterance.onend = (): void => handleComplete(true);
    utterance.onerror = (): void => handleComplete(false);

    if (entry.onBeforeSpeak) {
      try {
        entry.onBeforeSpeak();
      } catch {
        // Never allow squelch callback errors to block speech synthesis
      }
    }

    try {
      synth.speak(utterance);
    } catch {
      if (token === this.activeToken) {
        this.speaking = false;
        this.currentPriority = null;
        this.currentId = null;
        this.currentText = null;
        this.notifyState();
      }
    }
  }

  private pumpNext(): void {
    if (!this.enabled || this.volume <= 0.001 || this.speaking) return;
    const synth = this.ensureSynth();
    if (!synth) return;
    this.reconcileSpeakingState(synth);
    if (this.speaking) return;

    const next = this.queue.shift();
    if (!next) return;
    this.speakEntry(next, synth);
  }

  isSupported(): boolean {
    return this.ensureSynth() !== null;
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
  }

  setVolume(volume: number): void {
    this.volume = clamp(volume, 0, 1, this.volume);
    if (this.volume <= 0.001) {
      this.cancelAll();
    }
  }

  setRate(rate: number): void {
    this.rate = clamp(rate, MIN_RATE, MAX_RATE, this.rate);
  }

  cancelAll(): void {
    this.activeToken += 1;
    this.queue = [];
    this.speaking = false;
    this.currentPriority = null;
    this.currentId = null;
    this.currentText = null;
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
    if (!synth) return;

    const cleaned = sanitizeText(item.text);
    if (!cleaned) return;

    // Speed guard: skip routine chatter at 10x–20x so radio never backlogs
    if (item.priority === 'NORMAL' && this.speedMultiplier >= 10) {
      return;
    }

    this.reconcileSpeakingState(synth);

    // Prevent accidental duplicate queueing of the same utterance ID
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
      // Clear any queued non-emergency speech so urgent calls go through immediately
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

  speakNow(
    text: string,
    role: SpeechQueueItem['speakerRole'] = 'DISPATCH',
    onBeforeSpeak?: () => void,
    onAfterSpeak?: () => void,
  ): void {
    if (!this.enabled || this.volume <= 0.001) return;
    const synth = this.ensureSynth();
    if (!synth) return;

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

    // Preserve any queued EMERGENCY items while immediately replaying the requested message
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
