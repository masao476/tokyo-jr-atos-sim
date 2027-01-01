/**
 * TOKYO ATOS-23 — Main Control Room Shell (src/App.tsx)
 *
 * Hosts singleton AtosSimulationEngine, AtosSoundEngine & AtosRadioVoice instances via useRef,
 * runs a 60fps RAF loop driving simulation physics + audio/speech draining, feeds live
 * frames directly to NetworkMapView Canvas without React per-frame churn, and
 * syncs UI snapshots at ~6Hz (+ immediate sync on every user action).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtosRadioVoice,
  type RadioVoiceSettings,
} from './audio/radioVoice';
import {
  AtosSoundEngine,
  type SoundCategory,
  type SoundSettings,
} from './audio/soundEngine';
import { DispatchConsole } from './components/DispatchConsole';
import {
  IncidentControlModal,
  type IncidentModalMode,
} from './components/IncidentControlModal';
import { InterlockingView } from './components/InterlockingView';
import { MiniDiagramView } from './components/MiniDiagramView';
import { MissionOverlay } from './components/MissionOverlay';
import { NetworkMapView } from './components/NetworkMapView';
import { OnboardingTour } from './components/OnboardingTour';
import { RadioLogPanel } from './components/RadioLogPanel';
import { StationBoardPanel } from './components/StationBoardPanel';
import { SPEED_STEPS, TopCommandBar } from './components/TopCommandBar';
import { TrainListPanel } from './components/TrainListPanel';
import { TutorialOverlay } from './components/TutorialOverlay';
import { FREE_MODE_PRESETS } from './sim/data/scenarios';
import { LINES } from './sim/data/lines';
import { STATIONS } from './sim/data/stations';
import { AtosSimulationEngine } from './sim/engine';
import {
  applyShiftResultToCareer,
  CAREER_STORAGE_KEY,
  createDefaultCareerProfile,
  getRankForXp,
  parseCareerProfile,
  serializeCareerProfile,
} from './sim/career';
import {
  buildDailyScenario,
  RANDOM_FREQUENCY_META,
  RANDOM_IMPACT_META,
} from './sim/randomIncidents';
import type {
  CareerProfile,
  CareerShiftOutcome,
  DispatchCommand,
  DispatchResult,
  EndlessConfig,
  FreeModeConfig,
  IncidentState,
  LightingOverride,
  LineId,
  ManualIncidentInput,
  RadioCategory,
  RadioLogEntry,
  RandomIncidentConfig,
  SafetyGuardLevel,
  ScenarioBestRecord,
  ScenarioGrade,
  SelectionState,
  SimulationSnapshot,
  SpeechQueueItem,
  TrainState,
  WeatherCondition,
} from './sim/types';

type CenterViewMode = 'NETWORK' | 'LINE_STRIP' | 'DIAGRAM' | 'INTERLOCKING' | 'SPLIT';
type RightBottomTab = 'RADIO' | 'BOARD';
type ToastTone = 'ok' | 'err' | 'warn' | 'info' | 'fatal';

const SNAPSHOT_INTERVAL_MS = 160; // ~6Hz UI sync
const BEST_RECORDS_STORAGE_KEY = 'tokyo-atos-23-records-v1';
const ONBOARDED_STORAGE_KEY = 'tokyo-atos-23-onboarded-v1';
const SAFETY_GUARD_STORAGE_KEY = 'atos23_safety_guard_v1';

const GRADE_RANK: Record<ScenarioGrade, number> = {
  'S+': 6,
  S: 5,
  A: 4,
  B: 3,
  C: 2,
  D: 1,
};

function loadBestRecords(): Record<string, ScenarioBestRecord> {
  try {
    const raw = window.localStorage.getItem(BEST_RECORDS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, ScenarioBestRecord> = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Partial<ScenarioBestRecord>;
      if (
        typeof rec.scenarioId === 'string' &&
        typeof rec.bestGrade === 'string' &&
        rec.bestGrade in GRADE_RANK &&
        typeof rec.bestScorePoints === 'number' &&
        typeof rec.bestReliability === 'number'
      ) {
        clean[id] = {
          scenarioId: rec.scenarioId,
          bestGrade: rec.bestGrade as ScenarioGrade,
          bestScorePoints: rec.bestScorePoints,
          bestReliability: rec.bestReliability,
          updatedAtIso: typeof rec.updatedAtIso === 'string' ? rec.updatedAtIso : '',
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function saveBestRecords(records: Record<string, ScenarioBestRecord>): void {
  try {
    window.localStorage.setItem(BEST_RECORDS_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

function loadCareerProfile(legacyRecords?: Record<string, ScenarioBestRecord>): CareerProfile {
  try {
    const raw = window.localStorage.getItem(CAREER_STORAGE_KEY);
    return parseCareerProfile(raw, legacyRecords);
  } catch {
    return createDefaultCareerProfile();
  }
}

function saveCareerProfile(profile: CareerProfile): void {
  try {
    window.localStorage.setItem(CAREER_STORAGE_KEY, serializeCareerProfile(profile));
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

function loadOnboarded(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDED_STORAGE_KEY) === '1';
  } catch {
    return true;
  }
}

function markOnboarded(): void {
  try {
    window.localStorage.setItem(ONBOARDED_STORAGE_KEY, '1');
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

function loadSafetyGuardLevel(): SafetyGuardLevel {
  try {
    const raw = window.localStorage.getItem(SAFETY_GUARD_STORAGE_KEY);
    if (raw === 'APPRENTICE' || raw === 'STANDARD' || raw === 'EXPERT') return raw;
    return 'APPRENTICE';
  } catch {
    return 'APPRENTICE';
  }
}

function saveSafetyGuardLevel(level: SafetyGuardLevel): void {
  try {
    window.localStorage.setItem(SAFETY_GUARD_STORAGE_KEY, level);
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

function categoryToSpeakerRole(category: RadioCategory): SpeechQueueItem['speakerRole'] {
  switch (category) {
    case 'EMERGENCY':
      return 'EMERGENCY';
    case 'STATION':
      return 'STATION';
    case 'DRIVER':
      return 'DRIVER';
    case 'CONDUCTOR':
      return 'CONDUCTOR';
    case 'DISPATCH':
      return 'DISPATCH';
    case 'ATOS':
    case 'WEATHER':
    default:
      return 'ATOS';
  }
}

export interface AppProps {
  onSwitchToLite?: () => void;
}

export function App({ onSwitchToLite }: AppProps = {}): React.ReactElement {
  const engineRef = useRef<AtosSimulationEngine | null>(null);
  const soundRef = useRef<AtosSoundEngine | null>(null);
  const voiceRef = useRef<AtosRadioVoice | null>(null);

  if (!engineRef.current) {
    engineRef.current = new AtosSimulationEngine();
  }
  if (!soundRef.current) {
    soundRef.current = new AtosSoundEngine();
  }
  if (!voiceRef.current) {
    voiceRef.current = new AtosRadioVoice();
    voiceRef.current.setVolume(soundRef.current.getSettings().volume);
    voiceRef.current.setSpeedMultiplier(engineRef.current.getSnapshot().speedMultiplier);
  }

  const [snapshot, setSnapshot] = useState<SimulationSnapshot>(() =>
    engineRef.current!.getSnapshot(),
  );
  const [soundSettings, setSoundSettings] = useState<SoundSettings>(() =>
    soundRef.current!.getSettings(),
  );
  const [voiceSettings, setVoiceSettings] = useState<RadioVoiceSettings>(() =>
    voiceRef.current!.getSettings(),
  );

  const [centerMode, setCenterMode] = useState<CenterViewMode>('NETWORK');
  const [selectedLineId, setSelectedLineId] = useState<LineId | 'ALL'>('ALL');
  const [selection, setSelection] = useState<SelectionState>({ kind: 'NONE' });
  const [selectedStationId, setSelectedStationId] = useState<string>(
    () => engineRef.current!.getSnapshot().scenario?.focusStationId ?? 'shinjuku',
  );
  const [rightBottomTab, setRightBottomTab] = useState<RightBottomTab>('RADIO');
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [assistantEnabled, setAssistantEnabled] = useState(true);
  const [missionCollapsed, setMissionCollapsed] = useState(false);
  const [autoSlowdownEnabled, setAutoSlowdownEnabled] = useState(true);
  const [safetyGuardLevel, setSafetyGuardLevel] = useState<SafetyGuardLevel>(() =>
    loadSafetyGuardLevel(),
  );
  const [showAdvancedTabs, setShowAdvancedTabs] = useState(false);
  const [activeSpeechText, setActiveSpeechText] = useState<string | null>(null);
  const [bestRecords, setBestRecords] = useState<Record<string, ScenarioBestRecord>>(() =>
    loadBestRecords(),
  );
  const [careerProfile, setCareerProfile] = useState<CareerProfile>(() =>
    loadCareerProfile(loadBestRecords()),
  );
  const careerProfileRef = useRef<CareerProfile>(careerProfile);
  careerProfileRef.current = careerProfile;
  const [lastCareerOutcome, setLastCareerOutcome] = useState<CareerShiftOutcome | null>(null);
  const careerRankInfo = useMemo(() => getRankForXp(careerProfile.xp), [careerProfile.xp]);
  const dailyScenarioPreview = useMemo(() => buildDailyScenario(), []);

  const [modalMode, setModalMode] = useState<IncidentModalMode | null>(null);
  const [runKey, setRunKey] = useState(0);
  const lastFreeConfigRef = useRef<FreeModeConfig>(FREE_MODE_PRESETS[0].config);
  const lastEndlessConfigRef = useRef<EndlessConfig>({
    period: 'MORNING_RUSH',
    weather: 'CLEAR',
    windSpeedMs: 4,
    lightingOverride: 'AUTO',
    randomIncidents: {
      frequency: 'MEDIUM',
      impact: 'MIXED',
      lineScope: 'ALL',
    },
  });
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(() => !loadOnboarded());
  const [onboardingStep, setOnboardingStep] = useState(0);
  const [hasIssuedDispatch, setHasIssuedDispatch] = useState(false);
  const [hasOpenedInterlockingOrExtra, setHasOpenedInterlockingOrExtra] = useState(false);
  const [lastResult, setLastResult] = useState<DispatchResult | null>(null);
  const [toast, setToast] = useState<{ result: DispatchResult; id: number; tone: ToastTone } | null>(
    null,
  );
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(1);

  const [focusTarget, setFocusTarget] = useState<{
    kind: 'STATION' | 'TRAIN';
    id: string;
    nonce: number;
  } | null>(null);
  const focusNonceRef = useRef(1);
  const resultShownRef = useRef(false);

  const sectionKeys = useMemo(() => engineRef.current!.getSectionKeys(), []);

  // Subscribe radioVoice speech state for active highlighting in RadioLogPanel
  useEffect(() => {
    const voice = voiceRef.current;
    if (!voice) return;
    voice.setStateListener((st) => {
      setActiveSpeechText(st.speaking ? st.currentText : null);
      if (st.speaking) {
        soundRef.current?.startRadioCarrierBed();
      } else {
        soundRef.current?.stopRadioCarrierBed();
      }
    });
    return () => {
      voice.setStateListener(null);
      soundRef.current?.stopRadioCarrierBed();
    };
  }, []);

  // Keep radioVoice synced with mute, master volume, and speed multiplier
  useEffect(() => {
    const voice = voiceRef.current;
    if (!voice) return;
    voice.setSpeedMultiplier(snapshot.speedMultiplier);
    if (soundSettings.muted) {
      voice.cancelAll();
    }
  }, [snapshot.speedMultiplier, soundSettings.muted]);

  // Sync auto-slowdown preference to engine
  useEffect(() => {
    engineRef.current?.setAutoSlowdownEnabled(autoSlowdownEnabled);
  }, [autoSlowdownEnabled]);

  // Track onboarding Step 3 completion when interlocking or split view is opened
  useEffect(() => {
    if (centerMode === 'INTERLOCKING' || centerMode === 'SPLIT') {
      setHasOpenedInterlockingOrExtra(true);
    }
  }, [centerMode]);

  // Clear dangling train selection if selected train disappeared or finished/cancelled
  useEffect(() => {
    if (selection.kind !== 'TRAIN') return;
    const tr = snapshot.trains.find((t) => t.id === selection.trainId);
    if (!tr || tr.state === 'FINISHED' || tr.state === 'CANCELLED') {
      setSelection({ kind: 'NONE' });
    }
  }, [selection, snapshot.trains]);

  const recordBestIfImproved = useCallback((next: SimulationSnapshot) => {
    if (!next.scenarioCompleted || !next.scenarioResult) {
      return;
    }
    const res = next.scenarioResult;
    const shiftTitle =
      next.scenario?.title ??
      (next.mode === 'ENDLESS' ? 'エンドレスシフト' : 'フリーモード');

    const prevCareer = careerProfileRef.current;
    const { profile: updatedCareer, outcome } = applyShiftResultToCareer(
      prevCareer,
      res,
      shiftTitle,
    );
    careerProfileRef.current = updatedCareer;
    saveCareerProfile(updatedCareer);
    setCareerProfile(updatedCareer);
    setLastCareerOutcome(outcome);
    if (updatedCareer.scenarioBests !== prevCareer.scenarioBests) {
      setBestRecords(updatedCareer.scenarioBests);
      saveBestRecords(updatedCareer.scenarioBests);
    }

    if (res.failed || !next.scenario) {
      return;
    }
    const scenarioId = next.scenario.id;
    setBestRecords((prev) => {
      const existing = prev[scenarioId];
      const improved =
        !existing ||
        GRADE_RANK[res.grade] > GRADE_RANK[existing.bestGrade] ||
        (GRADE_RANK[res.grade] === GRADE_RANK[existing.bestGrade] &&
          res.scorePoints > existing.bestScorePoints) ||
        (GRADE_RANK[res.grade] === GRADE_RANK[existing.bestGrade] &&
          res.scorePoints === existing.bestScorePoints &&
          res.score > existing.bestReliability);
      if (!improved) return prev;
      const updated: Record<string, ScenarioBestRecord> = {
        ...prev,
        [scenarioId]: {
          scenarioId,
          bestGrade: res.grade,
          bestScorePoints: res.scorePoints,
          bestReliability: res.score,
          updatedAtIso: new Date().toISOString(),
        },
      };
      saveBestRecords(updated);
      return updated;
    });
  }, []);

  const syncSnapshot = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const next = engine.getSnapshot();
    setSnapshot(next);
    if (next.scenarioCompleted && next.scenarioResult && !resultShownRef.current) {
      resultShownRef.current = true;
      recordBestIfImproved(next);
      setModalMode('SCENARIO_RESULT');
    }
  }, [recordBestIfImproved]);

  const showToast = useCallback((result: DispatchResult, toneOverride?: ToastTone) => {
    const tone: ToastTone =
      toneOverride ??
      (result.soundCue === 'FATAL_ACCIDENT' ? 'fatal' : result.ok ? 'ok' : 'err');
    if (tone === 'ok' || tone === 'err' || tone === 'fatal') {
      setLastResult(result);
    }
    toastSeqRef.current += 1;
    setToast({ result, id: toastSeqRef.current, tone });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(
      () => {
        setToast(null);
        toastTimerRef.current = null;
      },
      tone === 'fatal' ? 8000 : tone === 'err' ? 5800 : 4200,
    );
  }, []);

  const drainAndPlayAudio = useCallback(() => {
    const engine = engineRef.current;
    const sound = soundRef.current;
    const voice = voiceRef.current;
    if (!engine || !sound) return;

    const cues = engine.drainAudioEvents();
    const speechItems = voice ? engine.drainSpeechQueue() : [];
    if (cues.length === 0 && speechItems.length === 0) return;

    const snap = engine.getSnapshot();
    const combo = snap.kpi.combo ?? 0;

    for (const cue of cues) {
      sound.play(cue, { combo });
    }

    if (voice && speechItems.length > 0 && !sound.getSettings().muted) {
      for (const item of speechItems) {
        voice.enqueue(
          item,
          () => {
            soundRef.current?.play('RADIO_SQUELCH_IN');
          },
          snap.speedMultiplier,
          () => {
            soundRef.current?.play('RADIO_SQUELCH_OUT');
          },
        );
      }
    }
  }, []);

  // Unlock Web Audio lazily on first user pointer/key gesture
  useEffect(() => {
    const unlock = () => {
      soundRef.current?.unlock();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  // Cleanup toast timer & cancel speech on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      voiceRef.current?.cancelAll();
    };
  }, []);

  // Main 60fps RAF loop driving physics engine + audio/speech + ~6Hz snapshot sync
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    let accumUiMs = 0;

    const frame = (now: number) => {
      rafId = window.requestAnimationFrame(frame);
      const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) * 0.001));
      const dtMs = now - lastTs;
      lastTs = now;

      const engine = engineRef.current;
      if (engine) {
        engine.tick(dtSec);
        drainAndPlayAudio();
        const slowReason = engine.drainAutoSlowdownEvent();
        if (slowReason) {
          voiceRef.current?.setSpeedMultiplier(1);
          showToast(
            {
              ok: true,
              code: 'AUTO_SLOWDOWN',
              message: `自動減速 (1x): ${slowReason}`,
              soundCue: 'CLICK_OK',
            },
            'warn',
          );
          syncSnapshot();
          accumUiMs = 0;
        }
      }

      accumUiMs += dtMs;
      if (accumUiMs >= SNAPSHOT_INTERVAL_MS) {
        accumUiMs = 0;
        syncSnapshot();
      }
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, [drainAndPlayAudio, showToast, syncSnapshot]);

  const getFrame = useCallback(() => engineRef.current!.getLiveRenderFrame(), []);

  const triggerFocus = useCallback((kind: 'STATION' | 'TRAIN', id: string) => {
    focusNonceRef.current += 1;
    setFocusTarget({ kind, id, nonce: focusNonceRef.current });
  }, []);

  // Dispatch wrapper with immediate sync & feedback
  const handleDispatch = useCallback(
    (cmd: DispatchCommand) => {
      const engine = engineRef.current;
      if (!engine) return;
      soundRef.current?.unlock();
      setHasIssuedDispatch(true);
      if (cmd.type === 'DISPATCH_EXTRA') {
        setHasOpenedInterlockingOrExtra(true);
      }
      const res = engine.dispatch(cmd);
      drainAndPlayAudio();
      syncSnapshot();
      if (res.soundCue === 'FATAL_ACCIDENT') {
        if (!resultShownRef.current) {
          resultShownRef.current = true;
          recordBestIfImproved(engine.getSnapshot());
        }
        setModalMode('SCENARIO_RESULT');
      }
      showToast(res);
    },
    [drainAndPlayAudio, recordBestIfImproved, showToast, syncSnapshot],
  );

  // Mission choice handler
  const handleResolveMissionChoice = useCallback(
    (missionId: string, choiceId: string) => {
      const engine = engineRef.current;
      if (!engine) return;
      soundRef.current?.unlock();
      setHasIssuedDispatch(true);
      const res = engine.resolveMissionChoice(missionId, choiceId);
      drainAndPlayAudio();
      syncSnapshot();
      if (res.soundCue === 'FATAL_ACCIDENT') {
        if (!resultShownRef.current) {
          resultShownRef.current = true;
          recordBestIfImproved(engine.getSnapshot());
        }
        setModalMode('SCENARIO_RESULT');
      }
      showToast(res);
    },
    [drainAndPlayAudio, recordBestIfImproved, showToast, syncSnapshot],
  );

  const handleTogglePause = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setPaused(!engine.getSnapshot().paused);
    syncSnapshot();
  }, [syncSnapshot]);

  const handleSetSpeed = useCallback(
    (mult: number) => {
      const engine = engineRef.current;
      if (!engine) return;
      engine.setSpeedMultiplier(mult);
      engine.setPaused(false);
      voiceRef.current?.setSpeedMultiplier(mult);
      syncSnapshot();
    },
    [syncSnapshot],
  );

  const handleToggleAutoSlowdown = useCallback((enabled: boolean) => {
    setAutoSlowdownEnabled(enabled);
    engineRef.current?.setAutoSlowdownEnabled(enabled);
  }, []);

  const handleSetSafetyGuardLevel = useCallback(
    (level: SafetyGuardLevel) => {
      setSafetyGuardLevel(level);
      saveSafetyGuardLevel(level);
      const label =
        level === 'APPRENTICE'
          ? '見習い（安全ロックON）'
          : level === 'STANDARD'
            ? '標準（危険操作は0.8秒長押し）'
            : '熟練（即時実行・保安事故注意）';
      showToast(
        {
          ok: true,
          code: 'SAFETY_GUARD_MODE',
          message: `安全ガード切替: ${label}`,
          soundCue: 'CLICK_OK',
        },
        'info',
      );
    },
    [showToast],
  );

  const handleSafetyBlockedNotice = useCallback(
    (message: string) => {
      soundRef.current?.unlock();
      soundRef.current?.play('BLOCK_REJECT');
      showToast(
        {
          ok: false,
          code: 'SAFETY_GUARD',
          message,
          soundCue: 'BLOCK_REJECT',
        },
        'warn',
      );
    },
    [showToast],
  );

  const handleSkipToNextEvent = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const curSnap = engine.getSnapshot();
    if (curSnap.scenarioCompleted || curSnap.gameOver) {
      syncSnapshot();
      showToast(
        {
          ok: true,
          code: 'SKIP_ENDED',
          message: '業務は既に終了しています。',
          soundCue: 'CLICK_OK',
        },
        'info',
      );
      return;
    }
    soundRef.current?.unlock();
    const { jumpedSec, reason } = engine.skipToNextEvent();
    voiceRef.current?.setSpeedMultiplier(engine.getSnapshot().speedMultiplier);
    drainAndPlayAudio();
    syncSnapshot();
    const isEnded = reason.includes('終了しています');
    const noNewEvent = reason.includes('新規イベントなし');
    showToast(
      {
        ok: true,
        code: noNewEvent ? 'SKIP_NO_EVENT' : 'SKIP_EVENT',
        message: isEnded
          ? reason
          : noNewEvent
            ? 'この先に新規イベントはありません'
            : `早送り完了 (+${jumpedSec}s): ${reason}`,
        soundCue: 'CLICK_OK',
      },
      'info',
    );
  }, [drainAndPlayAudio, showToast, syncSnapshot]);

  const handleSetLighting = useCallback(
    (override: LightingOverride) => {
      engineRef.current?.setLightingOverride(override);
      syncSnapshot();
    },
    [syncSnapshot],
  );

  const handleToggleMute = useCallback(() => {
    const sound = soundRef.current;
    const voice = voiceRef.current;
    if (!sound) return;
    sound.unlock();
    const cur = sound.getSettings();
    const nextMuted = !cur.muted;
    sound.setMuted(nextMuted);
    setSoundSettings(sound.getSettings());
    if (voice) {
      if (nextMuted) {
        voice.cancelAll();
        voice.setVolume(0);
      } else {
        voice.setVolume(cur.volume);
      }
      setVoiceSettings(voice.getSettings());
    }
  }, []);

  const handleSetVolume = useCallback((vol: number) => {
    const sound = soundRef.current;
    const voice = voiceRef.current;
    if (!sound) return;
    sound.unlock();
    sound.setVolume(vol);
    setSoundSettings(sound.getSettings());
    if (voice) {
      voice.setVolume(sound.getSettings().muted ? 0 : vol);
      setVoiceSettings(voice.getSettings());
    }
  }, []);

  const handleToggleSoundCategory = useCallback((category: SoundCategory, enabled: boolean) => {
    const sound = soundRef.current;
    if (!sound) return;
    sound.setCategoryEnabled(category, enabled);
    setSoundSettings(sound.getSettings());
  }, []);

  const handleToggleVoiceEnabled = useCallback((enabled: boolean) => {
    const voice = voiceRef.current;
    if (!voice) return;
    soundRef.current?.unlock();
    voice.setEnabled(enabled);
    if (!enabled) voice.cancelAll();
    setVoiceSettings(voice.getSettings());
  }, []);

  const handleSetVoiceRate = useCallback((rate: number) => {
    const voice = voiceRef.current;
    if (!voice) return;
    voice.setRate(rate);
    setVoiceSettings(voice.getSettings());
  }, []);

  const handleSpeakText = useCallback(
    (text: string, role: SpeechQueueItem['speakerRole'] = 'ATOS') => {
      const sound = soundRef.current;
      const voice = voiceRef.current;
      if (!voice || !sound) return;
      sound.unlock();
      voice.speakNow(
        text,
        role,
        () => {
          soundRef.current?.play('RADIO_SQUELCH_IN');
        },
        () => {
          soundRef.current?.play('RADIO_SQUELCH_OUT');
        },
      );
    },
    [],
  );

  const handleTestVoice = useCallback(() => {
    const sound = soundRef.current;
    const voice = voiceRef.current;
    if (!voice || !sound) return;
    sound.unlock();
    voice.speakCallResponseTest((cue) => {
      soundRef.current?.play(cue);
    });
  }, []);

  const handleSpeakLog = useCallback(
    (entry: RadioLogEntry) => {
      handleSpeakText(entry.text, categoryToSpeakerRole(entry.category));
    },
    [handleSpeakText],
  );

  // Coordinated selection handling across Map / List / Interlocking / Board
  const handleSelect = useCallback(
    (sel: SelectionState) => {
      setSelection(sel);
      if (sel.kind === 'STATION') {
        setSelectedStationId(sel.stationId);
      } else if (sel.kind === 'TRAIN') {
        const tr = engineRef.current
          ?.getLiveRenderFrame()
          .trains.find((t) => t.id === sel.trainId);
        const stId = tr?.currentStationId ?? tr?.nextStationId;
        if (stId) setSelectedStationId(stId);
      } else if (sel.kind === 'SECTION') {
        setSelectedStationId(sel.fromStationId);
      }
    },
    [],
  );

  const handleSelectTrainObj = useCallback(
    (train: TrainState) => {
      setSelection({ kind: 'TRAIN', trainId: train.id });
      const stId = train.currentStationId ?? train.nextStationId;
      if (stId) setSelectedStationId(stId);
      triggerFocus('TRAIN', train.id);
    },
    [triggerFocus],
  );

  const handleSelectTrainById = useCallback(
    (trainId: string) => {
      const tr = engineRef.current?.getLiveRenderFrame().trains.find((t) => t.id === trainId);
      if (!tr || tr.state === 'FINISHED' || tr.state === 'CANCELLED') {
        showToast(
          {
            ok: true,
            code: 'TRAIN_NOT_SPAWNED',
            message: 'この列車はまだ始発駅から発車前です。',
            soundCue: 'CLICK_OK',
          },
          'info',
        );
        return;
      }
      setSelection({ kind: 'TRAIN', trainId });
      const stId = tr.currentStationId ?? tr.nextStationId;
      if (stId) setSelectedStationId(stId);
      triggerFocus('TRAIN', tr.id);
    },
    [showToast, triggerFocus],
  );

  const handleFocusStation = useCallback(
    (stationId: string) => {
      if (!STATIONS[stationId]) return;
      if (
        centerMode === 'LINE_STRIP' &&
        selectedLineId !== 'ALL' &&
        !LINES[selectedLineId].stations.includes(stationId)
      ) {
        setCenterMode('NETWORK');
      }
      setSelectedStationId(stationId);
      setSelection({ kind: 'STATION', stationId });
      triggerFocus('STATION', stationId);
    },
    [centerMode, selectedLineId, triggerFocus],
  );

  const handleFocusCrowdedStation = useCallback(() => {
    const crowds = Object.values(engineRef.current?.getSnapshot().stationCrowds ?? {});
    if (crowds.length === 0) return;
    let worst = crowds[0];
    for (const c of crowds) {
      if (c.crowdPct > worst.crowdPct) {
        worst = c;
      }
    }
    handleFocusStation(worst.stationId);
    setRightCollapsed(false);
    setRightBottomTab('BOARD');
  }, [handleFocusStation]);

  const handleFocusTrainNumber = useCallback(
    (trainNumber: string) => {
      const tr = engineRef.current
        ?.getLiveRenderFrame()
        .trains.find((t) => t.trainNumber === trainNumber);
      if (!tr) return;
      handleSelectTrainObj(tr);
    },
    [handleSelectTrainObj],
  );

  const handleFocusIncident = useCallback(
    (incident: IncidentState) => {
      if (incident.lineId && selectedLineId !== 'ALL' && selectedLineId !== incident.lineId) {
        setSelectedLineId('ALL');
      }
      if (incident.stationId && incident.toStationId && incident.lineId) {
        setSelectedStationId(incident.stationId);
        setSelection({
          kind: 'SECTION',
          sectionKey: `${incident.lineId}:${[incident.stationId, incident.toStationId].sort().join('__')}`,
          lineId: incident.lineId,
          fromStationId: incident.stationId,
          toStationId: incident.toStationId,
        });
        triggerFocus('STATION', incident.stationId);
      } else if (incident.stationId) {
        handleFocusStation(incident.stationId);
      }
      if (centerMode === 'INTERLOCKING' && incident.stationId) {
        setSelectedStationId(incident.stationId);
      }
    },
    [centerMode, handleFocusStation, selectedLineId, triggerFocus],
  );

  const handleOpenInterlocking = useCallback(
    (stationId: string) => {
      setSelectedStationId(stationId);
      setCenterMode((prev) => (prev === 'SPLIT' ? 'SPLIT' : 'INTERLOCKING'));
      setMissionCollapsed(true);
    },
    [],
  );

  const resetRunUiState = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
    setModalMode(null);
    setSelectedLineId('ALL');
    setSelection({ kind: 'NONE' });
    setCenterMode('NETWORK');
    setMissionCollapsed(false);
    setLastResult(null);
    setLastCareerOutcome(null);
    setRunKey((k) => k + 1);
  }, []);

  const handleSelectScenario = useCallback(
    (scenarioId: string) => {
      const engine = engineRef.current;
      if (!engine) return;
      soundRef.current?.unlock();
      voiceRef.current?.cancelAll();
      resultShownRef.current = false;
      engine.loadScenario(scenarioId);
      const next = engine.getSnapshot();
      setSnapshot(next);
      resetRunUiState();
      const focusSt = next.scenario?.focusStationId ?? 'tokyo';
      setSelectedStationId(focusSt);
      soundRef.current?.play('ATOS_CHIME');
    },
    [resetRunUiState],
  );

  const handleStartDailyShift = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    soundRef.current?.unlock();
    voiceRef.current?.cancelAll();
    resultShownRef.current = false;
    const sc = engine.loadDailyShift(dailyScenarioPreview.dailyDateKey);
    const next = engine.getSnapshot();
    setSnapshot(next);
    resetRunUiState();
    setSelectedStationId(sc.focusStationId ?? 'tokyo');
    soundRef.current?.play('ATOS_CHIME');
  }, [dailyScenarioPreview.dailyDateKey, resetRunUiState]);

  const handleStartEndlessMode = useCallback(
    (config: EndlessConfig) => {
      const engine = engineRef.current;
      if (!engine) return;
      lastEndlessConfigRef.current = config;
      soundRef.current?.unlock();
      voiceRef.current?.cancelAll();
      resultShownRef.current = false;
      engine.loadEndlessMode(config);
      setSnapshot(engine.getSnapshot());
      resetRunUiState();
      setSelectedStationId('tokyo');
      soundRef.current?.play('ATOS_CHIME');
    },
    [resetRunUiState],
  );

  const handleRestartEndless = useCallback(() => {
    handleStartEndlessMode(lastEndlessConfigRef.current);
  }, [handleStartEndlessMode]);

  const handleFinishEndlessShift = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    soundRef.current?.unlock();
    const res = engine.finishEndlessShift();
    drainAndPlayAudio();
    syncSnapshot();
    if (res) {
      setModalMode('SCENARIO_RESULT');
    }
  }, [drainAndPlayAudio, syncSnapshot]);

  const handleUpdateRandomIncidents = useCallback(
    (config: RandomIncidentConfig) => {
      const engine = engineRef.current;
      if (!engine) return;
      engine.setRandomIncidentConfig(config);
      syncSnapshot();
      showToast(
        {
          ok: true,
          code: 'RANDOM_CONFIG_UPDATED',
          message:
            config.frequency === 'OFF'
              ? '自動ランダム障害を停止しました。'
              : `自動ランダム障害を更新：${RANDOM_FREQUENCY_META[config.frequency].shortLabel} / 影響:${RANDOM_IMPACT_META[config.impact].shortLabel}`,
          soundCue: 'CLICK_OK',
        },
        'info',
      );
    },
    [showToast, syncSnapshot],
  );

  const handleTriggerRandomIncidentNow = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    soundRef.current?.unlock();
    const res = engine.triggerRandomIncidentNow();
    drainAndPlayAudio();
    syncSnapshot();
    showToast(res);
    setModalMode(null);
  }, [drainAndPlayAudio, showToast, syncSnapshot]);

  const handleResetCareer = useCallback(() => {
    const fresh = createDefaultCareerProfile();
    careerProfileRef.current = fresh;
    setCareerProfile(fresh);
    setBestRecords({});
    saveBestRecords({});
    saveCareerProfile(fresh);
    setLastCareerOutcome(null);
    showToast(
      {
        ok: true,
        code: 'CAREER_RESET',
        message: 'キャリアデータを初期化しました。',
        soundCue: 'CLICK_OK',
      },
      'info',
    );
  }, [showToast]);

  const handleStartFreeMode = useCallback(
    (config: FreeModeConfig) => {
      const engine = engineRef.current;
      if (!engine) return;
      lastFreeConfigRef.current = config;
      soundRef.current?.unlock();
      voiceRef.current?.cancelAll();
      resultShownRef.current = false;
      engine.loadFreeMode(config);
      setSnapshot(engine.getSnapshot());
      resetRunUiState();
      setSelectedStationId('tokyo');
      soundRef.current?.play('ATOS_CHIME');
    },
    [resetRunUiState],
  );

  const handleRestartFreeMode = useCallback(() => {
    handleStartFreeMode(lastFreeConfigRef.current);
  }, [handleStartFreeMode]);

  const handleTriggerIncident = useCallback(
    (input: ManualIncidentInput) => {
      const engine = engineRef.current;
      if (!engine) return;
      soundRef.current?.unlock();
      const res = engine.triggerManualIncident(input);
      drainAndPlayAudio();
      syncSnapshot();
      showToast(res);
      setSelectedStationId(input.stationId);
      triggerFocus('STATION', input.stationId);
      setModalMode(null);
    },
    [drainAndPlayAudio, showToast, syncSnapshot, triggerFocus],
  );

  const handleApplyWeather = useCallback(
    (condition: WeatherCondition, windSpeedMs: number) => {
      const engine = engineRef.current;
      if (!engine) return;
      soundRef.current?.unlock();
      engine.setWeatherCondition(condition, windSpeedMs);
      drainAndPlayAudio();
      syncSnapshot();
      showToast({
        ok: true,
        code: 'WEATHER_UPDATED',
        message: `気象設定を更新しました（風速 ${windSpeedMs} m/s）。`,
        soundCue: 'CLICK_OK',
      });
    },
    [drainAndPlayAudio, showToast, syncSnapshot],
  );

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea' || target?.isContentEditable) {
        if (e.key === 'Escape') {
          target?.blur();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (tutorialOpen) {
          setTutorialOpen(false);
        } else if (modalMode) {
          setModalMode(null);
        } else {
          setSelection({ kind: 'NONE' });
        }
        return;
      }

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setTutorialOpen((prev) => !prev);
        return;
      }

      if (modalMode || tutorialOpen) return;

      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePause();
        return;
      }

      if (e.key >= '1' && e.key <= '6') {
        const idx = Number(e.key) - 1;
        const speed = SPEED_STEPS[idx];
        if (speed !== undefined) {
          e.preventDefault();
          handleSetSpeed(speed);
        }
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === 'm') {
        setCenterMode('NETWORK');
      } else if (lower === 'l') {
        setCenterMode('LINE_STRIP');
        if (selectedLineId === 'ALL') setSelectedLineId('JY');
      } else if (lower === 'g') {
        setCenterMode('DIAGRAM');
        if (selectedLineId === 'ALL') setSelectedLineId('JY');
        setMissionCollapsed(true);
      } else if (lower === 'f') {
        e.preventDefault();
        handleSkipToNextEvent();
      } else if (lower === 'i') {
        setCenterMode('INTERLOCKING');
        setMissionCollapsed(true);
      } else if (lower === 'd') {
        setCenterMode((prev) => {
          const next = prev === 'SPLIT' ? 'NETWORK' : 'SPLIT';
          if (next === 'SPLIT') setMissionCollapsed(true);
          return next;
        });
      } else if (lower === 's') {
        setRightCollapsed(false);
        setRightBottomTab((prev) => (prev === 'RADIO' ? 'BOARD' : 'RADIO'));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleSetSpeed,
    handleSkipToNextEvent,
    handleTogglePause,
    modalMode,
    selectedLineId,
    tutorialOpen,
  ]);

  // Departure board entries for the currently focused station
  const departures = useMemo(
    () => engineRef.current?.getStationDepartures(selectedStationId) ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedStationId, snapshot.timestampStr, snapshot.trains, snapshot.stationHeld],
  );

  const emergencyCount = useMemo(
    () => snapshot.radioLogs.filter((l) => l.category === 'EMERGENCY').length,
    [snapshot.radioLogs],
  );

  const selectedTrainId = selection.kind === 'TRAIN' ? selection.trainId : null;

  const selectionBreadcrumb = useMemo(() => {
    if (selection.kind === 'TRAIN') {
      const tr = snapshot.trains.find((t) => t.id === selection.trainId);
      if (tr) return `選択中: ${LINES[tr.lineId].shortName} ${tr.trainNumber}`;
    } else if (selection.kind === 'STATION') {
      return `選択中: ${STATIONS[selection.stationId]?.nameJa ?? selection.stationId} 駅`;
    } else if (selection.kind === 'SECTION') {
      const from = STATIONS[selection.fromStationId]?.nameJa ?? selection.fromStationId;
      const to = STATIONS[selection.toStationId]?.nameJa ?? selection.toStationId;
      return `選択中: ${LINES[selection.lineId].shortName} ${from}〜${to}`;
    }
    return `表示駅: ${STATIONS[selectedStationId]?.nameJa ?? selectedStationId}`;
  }, [selection, snapshot.trains, selectedStationId]);

  const mapViewMode: 'NETWORK' | 'LINE_STRIP' =
    centerMode === 'LINE_STRIP' ? 'LINE_STRIP' : 'NETWORK';

  const selectedStationCrowd = snapshot.stationCrowds[selectedStationId] ?? null;
  const hasActiveMission = useMemo(
    () =>
      snapshot.missions.some(
        (m) =>
          m.status === 'ACTIVE' ||
          m.status === 'MANUAL_TRACKING' ||
          m.status === 'RESOLVED',
      ),
    [snapshot.missions],
  );

  const handleCloseOnboarding = useCallback(() => {
    markOnboarded();
    setOnboardingOpen(false);
  }, []);

  return (
    <div className="atos-app-shell">
      <TopCommandBar
        mode={snapshot.mode}
        shiftKind={snapshot.shiftKind}
        endless={snapshot.endless}
        randomIncidents={snapshot.randomIncidents}
        scenario={snapshot.scenario}
        timestampStr={snapshot.timestampStr}
        paused={snapshot.paused}
        speedMultiplier={snapshot.speedMultiplier}
        weather={snapshot.weather}
        kpi={snapshot.kpi}
        activeAlertText={snapshot.activeAlertText}
        incidents={snapshot.incidents}
        soundSettings={soundSettings}
        voiceSettings={voiceSettings}
        safetyGuardLevel={safetyGuardLevel}
        onSetSafetyGuardLevel={handleSetSafetyGuardLevel}
        onTogglePause={handleTogglePause}
        onSetSpeed={handleSetSpeed}
        autoSlowdownEnabled={autoSlowdownEnabled}
        onToggleAutoSlowdown={handleToggleAutoSlowdown}
        onSkipToNextEvent={handleSkipToNextEvent}
        onSetLighting={handleSetLighting}
        onToggleMute={handleToggleMute}
        onSetVolume={handleSetVolume}
        onToggleSoundCategory={handleToggleSoundCategory}
        onToggleVoiceEnabled={handleToggleVoiceEnabled}
        onSetVoiceRate={handleSetVoiceRate}
        onTestVoice={handleTestVoice}
        onFocusCrowdedStation={handleFocusCrowdedStation}
        onOpenScenarioModal={() => setModalMode('SCENARIO_SELECT')}
        onOpenManualIncident={() => setModalMode('MANUAL_INCIDENT')}
        onOpenTutorial={() => setTutorialOpen(true)}
        onOpenShiftReport={() => setModalMode('SHIFT_REPORT')}
        onFocusIncident={handleFocusIncident}
      />

      <main className="atos-workspace">
        {/* Left Dock: Train List */}
        {!leftCollapsed && (
          <TrainListPanel
            trains={snapshot.trains}
            lineSummaries={snapshot.lineSummaries}
            selectedLineId={selectedLineId}
            selectedTrainId={selectedTrainId}
            onSelectLine={setSelectedLineId}
            onSelectTrain={handleSelectTrainObj}
            onCollapse={() => setLeftCollapsed(true)}
            onSwitchToLite={onSwitchToLite}
          />
        )}

        {/* Center Stage */}
        <div className="atos-center-stage">
          <div className="atos-center-bar">
            <div className="atos-center-bar-group">
              {leftCollapsed && (
                <>
                  <button
                    type="button"
                    className="atos-btn atos-btn--xs"
                    onClick={() => setLeftCollapsed(false)}
                    title="左パネル（在線一覧）を開く"
                  >
                    ▶ 一覧
                  </button>
                  {onSwitchToLite && (
                    <button
                      type="button"
                      className="atos-btn atos-btn--xs"
                      onClick={onSwitchToLite}
                      title="初心者向け「ぼくは鉄道指令員（かんたん版）」へ切り替え"
                    >
                      かんたん版
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className={`atos-view-tab ${centerMode === 'NETWORK' ? 'is-active' : ''}`}
                onClick={() => setCenterMode('NETWORK')}
              >
                全線運行盤 <span className="atos-kbd">M</span>
              </button>
              <button
                type="button"
                className={`atos-view-tab ${centerMode === 'LINE_STRIP' ? 'is-active' : ''}`}
                onClick={() => {
                  if (selectedLineId === 'ALL') setSelectedLineId('JY');
                  setCenterMode('LINE_STRIP');
                }}
              >
                路線モニタ <span className="atos-kbd">L</span>
              </button>
              <button
                type="button"
                className={`atos-view-tab ${centerMode === 'DIAGRAM' ? 'is-active' : ''}`}
                onClick={() => {
                  if (selectedLineId === 'ALL') setSelectedLineId('JY');
                  setCenterMode('DIAGRAM');
                  setMissionCollapsed(true);
                }}
              >
                ミニダイヤ <span className="atos-kbd">G</span>
              </button>
              <button
                type="button"
                className={`atos-view-tab ${centerMode === 'INTERLOCKING' ? 'is-active' : ''}`}
                onClick={() => {
                  setCenterMode('INTERLOCKING');
                  setMissionCollapsed(true);
                }}
              >
                電子連動盤 <span className="atos-kbd">I</span>
              </button>
              <button
                type="button"
                className={`atos-view-tab ${centerMode === 'SPLIT' ? 'is-active' : ''}`}
                onClick={() => {
                  setCenterMode('SPLIT');
                  setMissionCollapsed(true);
                }}
              >
                分割表示 <span className="atos-kbd">D</span>
              </button>
            </div>

            <div className="atos-center-bar-group">
              {snapshot.randomIncidents && snapshot.randomIncidents.config.frequency !== 'OFF' && (
                <button
                  type="button"
                  className={`atos-random-pill${snapshot.randomIncidents.config.frequency === 'CHAOS' || snapshot.randomIncidents.config.impact === 'SEVERE' ? ' is-severe' : ''}`}
                  onClick={() => setModalMode('MANUAL_INCIDENT')}
                  title="ランダム障害設定を開く（クリックで頻度・影響度合い変更）"
                >
                  ランダム: {RANDOM_FREQUENCY_META[snapshot.randomIncidents.config.frequency].shortLabel}/{RANDOM_IMPACT_META[snapshot.randomIncidents.config.impact].shortLabel}
                </button>
              )}
              {snapshot.mode === 'ENDLESS' && !snapshot.scenarioCompleted && (
                <button
                  type="button"
                  className="atos-btn atos-btn--xs atos-btn--warn"
                  onClick={handleFinishEndlessShift}
                  title="エンドレス勤務を終了して評価とキャリアXPを確定"
                >
                  勤務交代
                </button>
              )}
              <button
                type="button"
                className="atos-btn atos-btn--xs"
                onClick={() => setModalMode('CAREER')}
                title={`総合指令キャリア・表彰メダル（現在 ${careerRankInfo.titleJa}）`}
              >
                キャリア ({careerRankInfo.shortLabel})
              </button>
              <button
                type="button"
                className="atos-btn atos-btn--xs"
                onClick={() => setModalMode('SHIFT_REPORT')}
                title="運行推移・因果タイムラインレポートを表示"
              >
                推移レポート
              </button>
              <span className="atos-sel-crumb">{selectionBreadcrumb}</span>
              {rightCollapsed && (
                <button
                  type="button"
                  className="atos-btn atos-btn--xs"
                  onClick={() => setRightCollapsed(false)}
                  title="右パネル（指令・無線）を開く"
                >
                  指令 ◀
                </button>
              )}
            </div>
          </div>

          <div className="atos-center-content">
            {(centerMode === 'NETWORK' || centerMode === 'LINE_STRIP') && (
              <div className="atos-stage-full">
                <NetworkMapView
                  getFrame={getFrame}
                  sectionKeys={sectionKeys}
                  selectedLineId={selectedLineId}
                  onSelectLine={setSelectedLineId}
                  viewMode={mapViewMode}
                  onViewModeChange={(m) => setCenterMode(m)}
                  selection={selection}
                  onSelect={handleSelect}
                  focusTarget={focusTarget}
                  hideModeToggle
                  onDispatch={handleDispatch}
                  onOpenInterlocking={handleOpenInterlocking}
                  depots={snapshot.depots}
                  network={engineRef.current!.getNetwork()}
                  safetyGuardLevel={safetyGuardLevel}
                  onSafetyBlockedNotice={handleSafetyBlockedNotice}
                />
              </div>
            )}

            {centerMode === 'DIAGRAM' && (
              <div className="atos-stage-full">
                <MiniDiagramView
                  lineId={selectedLineId === 'ALL' ? 'JY' : selectedLineId}
                  onSelectLine={setSelectedLineId}
                  getDiagramData={(lid, past, fut) =>
                    engineRef.current!.getLineDiagramData(lid, past, fut)
                  }
                  selection={selection}
                  onSelect={handleSelect}
                  onOpenInterlocking={handleOpenInterlocking}
                  onSwitchView={(m) => setCenterMode(m)}
                />
              </div>
            )}

            {centerMode === 'INTERLOCKING' && (
              <div className="atos-stage-scroll">
                <InterlockingView
                  stationId={selectedStationId}
                  onStationChange={handleFocusStation}
                  stationLayouts={snapshot.stationLayouts}
                  blocks={snapshot.blocks}
                  trains={snapshot.trains}
                  depots={snapshot.depots}
                  junctionPriority={snapshot.junctionPriority}
                  selectedTrainId={selectedTrainId}
                  onSelectTrain={handleSelectTrainById}
                  onDispatch={handleDispatch}
                  stationCrowd={selectedStationCrowd}
                  stationCrowds={snapshot.stationCrowds}
                  incidents={snapshot.incidents}
                  weather={snapshot.weather}
                  stationHeld={snapshot.stationHeld}
                  scopedStationHolds={snapshot.scopedStationHolds}
                  network={engineRef.current!.getNetwork()}
                  safetyGuardLevel={safetyGuardLevel}
                  onSafetyBlockedNotice={handleSafetyBlockedNotice}
                />
              </div>
            )}

            {centerMode === 'SPLIT' && (
              <div className="atos-stage-split">
                <div className="atos-split-top">
                  <NetworkMapView
                    getFrame={getFrame}
                    sectionKeys={sectionKeys}
                    selectedLineId={selectedLineId}
                    onSelectLine={setSelectedLineId}
                    viewMode="NETWORK"
                    onViewModeChange={(m) => {
                      if (m === 'LINE_STRIP') setCenterMode('LINE_STRIP');
                    }}
                    selection={selection}
                    onSelect={handleSelect}
                    focusTarget={focusTarget}
                    hideModeToggle
                    onDispatch={handleDispatch}
                    onOpenInterlocking={handleOpenInterlocking}
                    depots={snapshot.depots}
                    network={engineRef.current!.getNetwork()}
                    safetyGuardLevel={safetyGuardLevel}
                    onSafetyBlockedNotice={handleSafetyBlockedNotice}
                  />
                </div>
                <div className="atos-split-bottom">
                  <InterlockingView
                    stationId={selectedStationId}
                    onStationChange={handleFocusStation}
                    stationLayouts={snapshot.stationLayouts}
                    blocks={snapshot.blocks}
                    trains={snapshot.trains}
                    depots={snapshot.depots}
                    junctionPriority={snapshot.junctionPriority}
                    selectedTrainId={selectedTrainId}
                    onSelectTrain={handleSelectTrainById}
                    onDispatch={handleDispatch}
                    stationCrowd={selectedStationCrowd}
                    stationCrowds={snapshot.stationCrowds}
                    incidents={snapshot.incidents}
                    weather={snapshot.weather}
                    stationHeld={snapshot.stationHeld}
                    scopedStationHolds={snapshot.scopedStationHolds}
                    network={engineRef.current!.getNetwork()}
                    safetyGuardLevel={safetyGuardLevel}
                    onSafetyBlockedNotice={handleSafetyBlockedNotice}
                  />
                </div>
              </div>
            )}

            {/* Mission Request Overlay & Assistant Navigator */}
            <MissionOverlay
              key={runKey}
              missions={snapshot.missions}
              assistantAdvice={snapshot.assistantAdvice}
              assistantEnabled={assistantEnabled}
              onToggleAssistant={(enabled) => setAssistantEnabled(enabled)}
              onSelectChoice={handleResolveMissionChoice}
              onFocusStation={handleFocusStation}
              onSpeakText={handleSpeakText}
              voiceEnabled={voiceSettings.enabled && !soundSettings.muted}
              depots={snapshot.depots}
              collapsed={missionCollapsed}
              hideNavBar={
                centerMode === 'INTERLOCKING' ||
                centerMode === 'SPLIT' ||
                centerMode === 'DIAGRAM'
              }
              onToggleCollapsed={() => setMissionCollapsed((prev) => !prev)}
              crowdGuidanceRemaining={snapshot.crowdGuidanceRemaining}
              crowdGuidanceCooldownSec={snapshot.crowdGuidanceCooldownSec}
            />
          </div>
        </div>

        {/* Right Dock: Dispatch Console + Radio Log / Station Board */}
        {!rightCollapsed && (
          <aside className="atos-dock-right" aria-label="指令コンソール・情報盤">
            <div className="atos-right-top">
              <DispatchConsole
                selection={selection}
                trains={snapshot.trains}
                blocks={snapshot.blocks}
                stationLayouts={snapshot.stationLayouts}
                stationHeld={snapshot.stationHeld}
                scopedStationHolds={snapshot.scopedStationHolds}
                throughServices={snapshot.throughServices}
                depots={snapshot.depots}
                junctionPriority={snapshot.junctionPriority}
                lastResult={lastResult}
                incidents={snapshot.incidents}
                weather={snapshot.weather}
                network={engineRef.current!.getNetwork()}
                safetyGuardLevel={safetyGuardLevel}
                onSafetyBlockedNotice={handleSafetyBlockedNotice}
                showAdvancedTabs={showAdvancedTabs}
                onToggleAdvancedTabs={() => setShowAdvancedTabs((v) => !v)}
                onDispatch={handleDispatch}
                onOpenInterlocking={handleOpenInterlocking}
              />
            </div>

            <div className="atos-right-bottom">
              <div className="atos-right-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightBottomTab === 'RADIO'}
                  className={`atos-dock-tab ${rightBottomTab === 'RADIO' ? 'is-active' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => setRightBottomTab('RADIO')}
                >
                  列車無線・ログ
                  {emergencyCount > 0 && (
                    <span className="atos-badge-dot">{emergencyCount}</span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightBottomTab === 'BOARD'}
                  className={`atos-dock-tab ${rightBottomTab === 'BOARD' ? 'is-active' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => setRightBottomTab('BOARD')}
                >
                  発車標 ({STATIONS[selectedStationId]?.nameJa ?? ''})
                </button>
                <button
                  type="button"
                  className="atos-dock-tab"
                  style={{ flex: '0 0 28px', padding: 0 }}
                  onClick={() => setRightCollapsed(true)}
                  title="右パネルを閉じる"
                >
                  ▶
                </button>
              </div>

              <div className="atos-right-tab-content">
                {rightBottomTab === 'RADIO' ? (
                  <RadioLogPanel
                    logs={snapshot.radioLogs}
                    onFocusStation={handleFocusStation}
                    onFocusTrainNumber={handleFocusTrainNumber}
                    onSpeakLog={handleSpeakLog}
                    activeIncidents={snapshot.incidents}
                    activeSpeechText={activeSpeechText}
                  />
                ) : (
                  <div className="atos-right-board-scroll">
                    <StationBoardPanel
                      stationId={selectedStationId}
                      departures={departures}
                      timestampStr={snapshot.timestampStr}
                      onSelectTrain={handleSelectTrainById}
                      onOpenInterlocking={handleOpenInterlocking}
                      stationCrowd={selectedStationCrowd}
                    />
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </main>

      {/* Modals & Overlays */}
      <IncidentControlModal
        mode={modalMode}
        currentScenarioId={snapshot.scenario?.id ?? null}
        scenarioResult={snapshot.scenarioResult}
        currentWeather={snapshot.weather}
        bestRecords={bestRecords}
        doorReopenCount={snapshot.kpi.doorReopenCount}
        liveShiftReport={
          modalMode === 'SHIFT_REPORT' ? engineRef.current!.getLiveShiftReport() : null
        }
        liveKpi={snapshot.kpi}
        currentScenarioTitle={
          snapshot.scenario?.title ??
          (snapshot.mode === 'ENDLESS' ? 'エンドレスシフト' : 'フリーモード')
        }
        careerProfile={careerProfile}
        lastCareerOutcome={lastCareerOutcome}
        randomIncidents={snapshot.randomIncidents}
        dailyScenario={dailyScenarioPreview}
        onClose={() => setModalMode(null)}
        onSelectScenario={handleSelectScenario}
        onStartFreeMode={handleStartFreeMode}
        onRestartFreeMode={handleRestartFreeMode}
        onStartDailyShift={handleStartDailyShift}
        onStartEndlessMode={handleStartEndlessMode}
        onRestartEndless={handleRestartEndless}
        onUpdateRandomIncidents={handleUpdateRandomIncidents}
        onTriggerRandomIncidentNow={handleTriggerRandomIncidentNow}
        onOpenCareer={() => setModalMode('CAREER')}
        onResetCareer={handleResetCareer}
        onTriggerIncident={handleTriggerIncident}
        onApplyWeather={handleApplyWeather}
      />

      <TutorialOverlay
        open={tutorialOpen}
        onClose={() => setTutorialOpen(false)}
        onStartOnboarding={() => {
          setTutorialOpen(false);
          setOnboardingStep(0);
          setOnboardingOpen(true);
        }}
      />

      <OnboardingTour
        open={onboardingOpen && !modalMode && !tutorialOpen}
        step={onboardingStep}
        onNext={() => setOnboardingStep((prev) => Math.min(2, prev + 1))}
        onPrev={() => setOnboardingStep((prev) => Math.max(0, prev - 1))}
        onSkip={handleCloseOnboarding}
        onComplete={handleCloseOnboarding}
        onJumpToEvent={handleSkipToNextEvent}
        stepProgress={{
          hasActiveMission,
          hasIssuedDispatch,
          hasOpenedInterlockingOrExtra,
        }}
      />

      {/* Dispatch Feedback Toast (Top-Center to keep bottom nav & interlocking buttons unobstructed) */}
      {toast && (
        <div
          className={`atos-toast-container${
            snapshot.activeAlertText || snapshot.incidents.some((inc) => inc.active && !inc.resolved)
              ? ' has-ticker'
              : ''
          }`}
        >
          <div
            className={`atos-toast is-${toast.tone}`}
            role="status"
            aria-live="polite"
          >
            <span className="atos-toast-status">
              {toast.tone === 'fatal'
                ? '⛔ 保安事故'
                : toast.tone === 'ok'
                  ? '✓ 指令完了'
                  : toast.tone === 'err'
                    ? '✕ 連動拒否'
                    : toast.tone === 'warn'
                      ? '⚠ 速度制御'
                      : '⏭ 早送り'}
            </span>
            <span className="atos-toast-msg">{toast.result.message}</span>
            <button
              type="button"
              className="atos-btn atos-btn--xs atos-btn--ghost atos-toast-close"
              onClick={() => setToast(null)}
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
