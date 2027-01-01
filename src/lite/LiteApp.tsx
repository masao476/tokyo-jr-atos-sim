/**
 * TOKYO ATOS LITE — Beginner-Friendly ATC-Style Dispatch App
 * (src/lite/LiteApp.tsx)
 *
 * "ぼくは航空管制官"-inspired rail dispatch experience powered by the real
 * AtosSimulationEngine underneath:
 * - Stage Select with HYBRID / FULL_MANUAL scope toggle + 5 stages + Random customizer
 * - Bright box-garden diorama Canvas + right-hand Train Strips (1-click clearances)
 * - Authentic 2-way Japanese radio Call & Response subtitle bar & waveform
 * - Rich Voice Quality Settings (multi-voice casting, role overrides, call/response test, optional local VOICEVOX)
 * - Seamless 1-click switch to Pro ATOS-23 mode
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AtosRadioVoice } from '../audio/radioVoice';
import { AtosSoundEngine } from '../audio/soundEngine';
import { LINES } from '../sim/data/lines';
import {
  RANDOM_FREQUENCY_META,
  RANDOM_FREQUENCY_ORDER,
  RANDOM_IMPACT_META,
  RANDOM_IMPACT_ORDER,
} from '../sim/randomIncidents';
import type {
  JunctionPriorityMode,
  RandomIncidentFrequency,
  RandomIncidentImpact,
  SpeechQueueItem,
  TimePeriod,
  WeatherCondition,
} from '../sim/types';
import {
  LiteController,
  type LiteSnapshot,
  type LiteStripAction,
} from './liteController';
import { LiteDioramaCanvas } from './LiteDioramaCanvas';
import {
  buildLiteCustomRandomStage,
  LITE_RANDOM_STATION_OPTIONS,
  LITE_STAGES,
  type LiteControlScope,
  type LiteStageDef,
} from './liteStages';

export interface LiteAppProps {
  onSwitchToPro: () => void;
}

interface LiteRecord {
  stars: 0 | 1 | 2 | 3;
  bestScore: number;
  grade: string;
}

const LITE_RECORDS_KEY = 'tokyo-atos-23-lite-records-v1';

const SPEAKER_META: Record<
  SpeechQueueItem['speakerRole'],
  { label: string; cls: string }
> = {
  DISPATCH: { label: '指令', cls: 'is-dispatch' },
  DRIVER: { label: '運転士', cls: 'is-driver' },
  CONDUCTOR: { label: '車掌', cls: 'is-conductor' },
  STATION: { label: '駅長', cls: 'is-station' },
  ATOS: { label: 'ATOS', cls: 'is-atos' },
  EMERGENCY: { label: '緊急', cls: 'is-emergency' },
};

function loadLiteRecords(): Record<string, LiteRecord> {
  try {
    const raw = window.localStorage.getItem(LITE_RECORDS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, LiteRecord>;
  } catch {
    return {};
  }
}

function saveLiteRecords(rec: Record<string, LiteRecord>): void {
  try {
    window.localStorage.setItem(LITE_RECORDS_KEY, JSON.stringify(rec));
  } catch {
    // Ignore storage quota errors
  }
}

function formatMmSs(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export const LiteApp: React.FC<LiteAppProps> = ({ onSwitchToPro }) => {
  const controllerRef = useRef<LiteController | null>(null);
  const soundRef = useRef<AtosSoundEngine | null>(null);
  const voiceRef = useRef<AtosRadioVoice | null>(null);
  const recordSavedForRunRef = useRef(false);

  const [screen, setScreen] = useState<'SELECT' | 'PLAY'>('SELECT');
  const [controlScope, setControlScope] = useState<LiteControlScope>('HYBRID');
  const [snapshot, setSnapshot] = useState<LiteSnapshot | null>(null);
  const [selectedTrainId, setSelectedTrainId] = useState<string | null>(null);
  const [records, setRecords] = useState<Record<string, LiteRecord>>(() => loadLiteRecords());
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Voice & Audio UI states
  const [muted, setMuted] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [voiceRate, setVoiceRate] = useState(1.0);
  const [multiVoice, setMultiVoice] = useState(true);
  const [voicevoxEnabled, setVoicevoxEnabled] = useState(false);
  const [voicevoxUrl, setVoicevoxUrl] = useState('http://127.0.0.1:50021');
  const [voicevoxRadioFilter, setVoicevoxRadioFilter] = useState(true);
  const [roleOverrides, setRoleOverrides] = useState<
    Partial<Record<SpeechQueueItem['speakerRole'], string>>
  >({});
  const [voicevoxTestState, setVoicevoxTestState] = useState<{
    testing: boolean;
    ok?: boolean;
    message?: string;
  }>({ testing: false });
  const [voiceSettingsOpen, setVoiceSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [speakingState, setSpeakingState] = useState<{
    speaking: boolean;
    role: SpeechQueueItem['speakerRole'] | null;
    text: string | null;
  }>({ speaking: false, role: null, text: null });

  // Custom Random stage builder state on Select screen
  const [randStationId, setRandStationId] = useState('shinjuku');
  const [randPeriod, setRandPeriod] = useState<TimePeriod>('MORNING_RUSH');
  const [randWeather, setRandWeather] = useState<WeatherCondition>('CLEAR');
  const [randFreq, setRandFreq] = useState<RandomIncidentFrequency>('MEDIUM');
  const [randImpact, setRandImpact] = useState<RandomIncidentImpact>('MINOR');

  // Initialize audio engines once & hydrate persisted voice settings
  useEffect(() => {
    const sound = new AtosSoundEngine();
    const voice = new AtosRadioVoice();
    soundRef.current = sound;
    voiceRef.current = voice;

    const vSet = voice.getSettings();
    setVoiceEnabled(vSet.enabled);
    setVoiceRate(vSet.rate);
    setMultiVoice(vSet.multiVoiceCasting);
    setVoicevoxEnabled(vSet.voicevoxEnabled);
    setVoicevoxUrl(vSet.voicevoxBaseUrl);
    setVoicevoxRadioFilter(vSet.voicevoxRadioFilter);
    setRoleOverrides(voice.getRoleVoiceOverrides());

    voice.setStateListener((st) => {
      setSpeakingState({
        speaking: st.speaking,
        role: st.currentSpeakerRole,
        text: st.currentText,
      });
      if (st.speaking) {
        sound.startRadioCarrierBed();
      } else {
        sound.stopRadioCarrierBed();
      }
    });

    return () => {
      voice.setStateListener(null);
      voice.dispose();
      sound.stopRadioCarrierBed();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const showToast = useCallback((text: string, tone: 'ok' | 'warn' = 'ok') => {
    setToast({ text, tone });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2600);
  }, []);

  const flushControllerAudio = useCallback(() => {
    const ctrl = controllerRef.current;
    const sound = soundRef.current;
    const voice = voiceRef.current;
    if (!ctrl) return;

    const cues = ctrl.drainAudioCues();
    if (sound) {
      for (const cue of cues) {
        sound.play(cue);
      }
    }

    const dialogues = ctrl.drainDialogues();
    if (voice && sound) {
      for (const turns of dialogues) {
        voice.enqueueDialogue(
          turns.map((t) => ({
            speakerRole: t.speakerRole,
            text: t.text,
            priority: t.priority,
            pauseAfterMs: t.pauseAfterMs,
            onBeforeSpeak: t.audioBefore ? () => sound.play(t.audioBefore!) : undefined,
            onAfterSpeak: t.audioAfter ? () => sound.play(t.audioAfter!) : undefined,
          })),
        );
      }
    }
  }, []);

  const startStage = useCallback(
    (stage: LiteStageDef, scopeOverride?: LiteControlScope) => {
      const nextScope = scopeOverride ?? controlScope;
      soundRef.current?.unlock();
      voiceRef.current?.cancelAll();
      recordSavedForRunRef.current = false;

      if (!controllerRef.current) {
        controllerRef.current = new LiteController(stage, nextScope);
      } else {
        controllerRef.current.loadStage(stage, nextScope);
      }
      setSelectedTrainId(null);
      setHistoryOpen(false);
      setScreen('PLAY');
      setSnapshot(controllerRef.current.getSnapshot());
      flushControllerAudio();
    },
    [controlScope, flushControllerAudio],
  );

  // Simulation loop while playing
  useEffect(() => {
    if (screen !== 'PLAY') return;
    let rafId = 0;
    let lastMs = performance.now();
    let lastUiMs = 0;

    const loop = (nowMs: number) => {
      rafId = window.requestAnimationFrame(loop);
      const dt = Math.min(0.25, Math.max(0, (nowMs - lastMs) / 1000));
      lastMs = nowMs;

      const ctrl = controllerRef.current;
      if (!ctrl) return;
      ctrl.tick(dt);
      flushControllerAudio();

      if (nowMs - lastUiMs >= 160) {
        lastUiMs = nowMs;
        const next = ctrl.getSnapshot();
        setSnapshot(next);
        if (next.result && !recordSavedForRunRef.current && next.result.cleared) {
          recordSavedForRunRef.current = true;
          setRecords((prev) => {
            const old = prev[next.stage.id];
            const improved =
              !old ||
              next.result!.stars > old.stars ||
              (next.result!.stars === old.stars && next.result!.score > old.bestScore);
            if (!improved) return prev;
            const updated = {
              ...prev,
              [next.stage.id]: {
                stars: next.result!.stars,
                bestScore: next.result!.score,
                grade: next.result!.grade,
              },
            };
            saveLiteRecords(updated);
            return updated;
          });
        }
      }
    };

    rafId = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(rafId);
  }, [screen, flushControllerAudio]);

  const handleAction = useCallback(
    (action: LiteStripAction) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      soundRef.current?.unlock();
      const res = ctrl.executeAction(action);
      flushControllerAudio();
      const next = ctrl.getSnapshot();
      setSnapshot(next);
      showToast(res.message, res.ok ? 'ok' : 'warn');
    },
    [flushControllerAudio, showToast],
  );

  const handleScopeChangeLive = useCallback((nextScope: LiteControlScope) => {
    setControlScope(nextScope);
    if (controllerRef.current) {
      controllerRef.current.setControlScope(nextScope);
      setSnapshot(controllerRef.current.getSnapshot());
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      soundRef.current?.setMuted(next);
      voiceRef.current?.setVolume(next ? 0 : 0.85);
      if (next) voiceRef.current?.cancelAll();
      return next;
    });
  }, []);

  const handleToggleVoice = useCallback((enabled: boolean) => {
    setVoiceEnabled(enabled);
    voiceRef.current?.setEnabled(enabled);
  }, []);

  const handleVoiceRate = useCallback((rate: number) => {
    setVoiceRate(rate);
    voiceRef.current?.setRate(rate);
  }, []);

  const handleMultiVoice = useCallback((enabled: boolean) => {
    setMultiVoice(enabled);
    voiceRef.current?.setMultiVoiceCasting(enabled);
  }, []);

  const handleVoicevoxChange = useCallback(
    (enabled: boolean, url: string, radioFilter = voicevoxRadioFilter) => {
      setVoicevoxEnabled(enabled);
      setVoicevoxUrl(url);
      setVoicevoxRadioFilter(radioFilter);
      setVoicevoxTestState({ testing: false });
      voiceRef.current?.setVoicevoxConfig({ enabled, baseUrl: url, radioFilter });
    },
    [voicevoxRadioFilter],
  );

  const handleRoleVoiceOverride = useCallback(
    (role: SpeechQueueItem['speakerRole'], voiceURI: string) => {
      const next = voiceURI || null;
      voiceRef.current?.setRoleVoiceOverride(role, next);
      setRoleOverrides((prev) => {
        const copy = { ...prev };
        if (!next) delete copy[role];
        else copy[role] = next;
        return copy;
      });
    },
    [],
  );

  const handleTestVoicevoxConnection = useCallback(async () => {
    const voice = voiceRef.current;
    if (!voice) return;
    setVoicevoxTestState({ testing: true });
    voice.setVoicevoxConfig({
      enabled: voicevoxEnabled,
      baseUrl: voicevoxUrl,
      radioFilter: voicevoxRadioFilter,
    });
    const res = await voice.testVoicevoxConnection();
    if (res.ok) {
      const sample = res.sampleNames.length > 0 ? `（例: ${res.sampleNames.join('・')}）` : '';
      setVoicevoxTestState({
        testing: false,
        ok: true,
        message: `接続成功：${res.speakerCount} 話者検出${sample}`,
      });
    } else {
      setVoicevoxTestState({
        testing: false,
        ok: false,
        message: `未起動 / 接続失敗：${res.error ?? 'サーバーが見つかりません'}`,
      });
    }
  }, [voicevoxEnabled, voicevoxUrl, voicevoxRadioFilter]);

  const handleTestDialogue = useCallback(() => {
    soundRef.current?.unlock();
    voiceRef.current?.speakCallResponseTest((cue) => {
      soundRef.current?.play(cue);
    });
  }, []);

  const availableVoices = useMemo(
    () => (voiceSettingsOpen ? voiceRef.current?.getAvailableJapaneseVoices() ?? [] : []),
    [voiceSettingsOpen],
  );

  const nextStage = useMemo(() => {
    if (!snapshot) return null;
    const idx = LITE_STAGES.findIndex((s) => s.id === snapshot.stage.id);
    if (idx >= 0 && idx + 1 < LITE_STAGES.length) return LITE_STAGES[idx + 1];
    return null;
  }, [snapshot]);

  // Active radio subtitle (prefer currently speaking line, else latest feed entry)
  const subtitle = speakingState.speaking && speakingState.text
    ? {
        role: speakingState.role ?? 'DISPATCH',
        text: speakingState.text,
        live: true,
      }
    : snapshot?.radioFeed[0]
      ? {
          role: snapshot.radioFeed[0].speakerRole,
          text: snapshot.radioFeed[0].text,
          live: false,
        }
      : {
          role: 'ATOS' as SpeechQueueItem['speakerRole'],
          text: '指令準備完了。光っているカードの許可ボタンを押すと、運転士との無線交信が始まります。',
          live: false,
        };

  const spMeta = SPEAKER_META[subtitle.role] ?? SPEAKER_META.ATOS;

  // =========================================================================
  // STAGE SELECT SCREEN
  // =========================================================================
  if (screen === 'SELECT' || !snapshot) {
    return (
      <div className="atos-lite-shell">
        <header className="atos-lite-select-header">
          <div>
            <div className="atos-lite-brand-row">
              <span className="atos-lite-brand-pill">かんたん版</span>
              <h1>ぼくは鉄道指令員</h1>
              <span className="atos-lite-brand-sub">TOKYO ATOS LITE</span>
            </div>
            <p>
              明るい箱庭ジオラマと光るワンクリック指令カードで遊ぶ初心者向け運行管理。無線音声は本格2往復コール＆レスポンス！
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              className="atos-lite-btn is-secondary"
              onClick={handleTestDialogue}
            >
              無線テスト再生
            </button>
            <button
              type="button"
              className="atos-lite-btn is-pro-switch"
              onClick={onSwitchToPro}
            >
              本格ATOSプロ版へ切替
            </button>
          </div>
        </header>

        <main className="atos-lite-select-body">
          {/* Control scope selector (Option 2A / 2B) */}
          <section className="atos-lite-scope-card" aria-label="操作範囲モード選択">
            <div style={{ fontWeight: 800, fontSize: 13, color: '#0f172a' }}>
              操作モード（プレイ中いつでも切替OK）
            </div>
            <div className="atos-lite-scope-options">
              <button
                type="button"
                className={`atos-lite-scope-btn${controlScope === 'HYBRID' ? ' is-active' : ''}`}
                onClick={() => setControlScope('HYBRID')}
                aria-pressed={controlScope === 'HYBRID'}
              >
                <strong>注目列車のみ（おすすめ）</strong>
                <span>対象路線の列車（最大8本）を手動許可し、周囲の他路線は自動運行します。</span>
              </button>
              <button
                type="button"
                className={`atos-lite-scope-btn${controlScope === 'FULL_MANUAL' ? ' is-active' : ''}`}
                onClick={() => setControlScope('FULL_MANUAL')}
                aria-pressed={controlScope === 'FULL_MANUAL'}
              >
                <strong>全列車フル手動（ぼく管式）</strong>
                <span>対象駅に発着する全路線の列車（最大12本）を1本ずつ進入・発車許可します。</span>
              </button>
            </div>
          </section>

          {/* 5 Curated Stages */}
          <section className="atos-lite-stage-grid">
            {LITE_STAGES.map((stage) => {
              const rec = records[stage.id];
              return (
                <article key={stage.id} className="atos-lite-stage-card">
                  <div className="atos-lite-stage-top">
                    <span className="atos-lite-stage-code">{stage.code}</span>
                    <span className="atos-lite-stage-diff" aria-label={`難易度 ${stage.starsDifficulty}`}>
                      {'★'.repeat(stage.starsDifficulty)}{'☆'.repeat(5 - stage.starsDifficulty)}
                    </span>
                    {rec && (
                      <span className="atos-lite-stage-best">
                        {'★'.repeat(rec.stars)} {rec.grade}
                      </span>
                    )}
                  </div>
                  <h3>{stage.title}</h3>
                  <div className="atos-lite-stage-sub">{stage.subtitle}</div>
                  <p className="atos-lite-stage-desc">{stage.description}</p>
                  <div className="atos-lite-stage-lines">
                    {stage.focusLineIds.map((lid) => (
                      <span
                        key={lid}
                        className="atos-lite-line-chip"
                        style={{
                          backgroundColor: LINES[lid].color,
                          color: lid === 'JB' || lid === 'JY' ? '#0f172a' : '#ffffff',
                        }}
                      >
                        {LINES[lid].shortName}
                      </span>
                    ))}
                    <span className="atos-lite-stage-meta">
                      目標 {stage.targetDispatches}本 · 約{Math.round(stage.durationSec / 60)}分
                    </span>
                  </div>
                  <button
                    type="button"
                    className="atos-lite-btn is-primary"
                    onClick={() => startStage(stage)}
                  >
                    プレイ開始
                  </button>
                </article>
              );
            })}

            {/* Custom Random Incident Stage Card */}
            <article className="atos-lite-stage-card is-random">
              <div className="atos-lite-stage-top">
                <span className="atos-lite-stage-code is-random">RND</span>
                <span className="atos-lite-stage-meta">頻度・影響度合いカスタム</span>
              </div>
              <h3>おかわりランダムシフト</h3>
              <div className="atos-lite-stage-sub">好きな駅とトラブル設定で何度でも挑戦！</div>
              <div className="atos-lite-rand-form">
                <label>
                  <span>駅</span>
                  <select value={randStationId} onChange={(e) => setRandStationId(e.target.value)}>
                    {LITE_RANDOM_STATION_OPTIONS.map((o) => (
                      <option key={o.stationId} value={o.stationId}>{o.label}</option>
                    ))}
                  </select>
                </label>
                <div className="atos-lite-rand-row2">
                  <label>
                    <span>時間帯</span>
                    <select value={randPeriod} onChange={(e) => setRandPeriod(e.target.value as TimePeriod)}>
                      <option value="DAYTIME">昼 (12:00)</option>
                      <option value="MORNING_RUSH">朝ラッシュ</option>
                      <option value="EVENING_RUSH">夕ラッシュ</option>
                    </select>
                  </label>
                  <label>
                    <span>天候</span>
                    <select value={randWeather} onChange={(e) => setRandWeather(e.target.value as WeatherCondition)}>
                      <option value="CLEAR">晴</option>
                      <option value="CLOUDY">曇</option>
                      <option value="RAIN">雨</option>
                      <option value="HIGH_WIND">強風</option>
                    </select>
                  </label>
                </div>
                <div className="atos-lite-rand-row2">
                  <label>
                    <span>障害頻度</span>
                    <select value={randFreq} onChange={(e) => setRandFreq(e.target.value as RandomIncidentFrequency)}>
                      {RANDOM_FREQUENCY_ORDER.filter((f) => f !== 'OFF').map((fid) => (
                        <option key={fid} value={fid}>{RANDOM_FREQUENCY_META[fid].label}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span>影響度合い</span>
                    <select value={randImpact} onChange={(e) => setRandImpact(e.target.value as RandomIncidentImpact)}>
                      {RANDOM_IMPACT_ORDER.map((iid) => (
                        <option key={iid} value={iid}>{RANDOM_IMPACT_META[iid].label}</option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
              <button
                type="button"
                className="atos-lite-btn is-amber"
                onClick={() =>
                  startStage(
                    buildLiteCustomRandomStage({
                      stationId: randStationId,
                      period: randPeriod,
                      weather: randWeather,
                      windSpeedMs: randWeather === 'HIGH_WIND' ? 19 : 4,
                      randomIncidents: {
                        frequency: randFreq,
                        impact: randImpact,
                        lineScope: 'ALL',
                      },
                    }),
                  )
                }
              >
                ランダム開始
              </button>
            </article>
          </section>
        </main>
      </div>
    );
  }

  // =========================================================================
  // ACTIVE GAMEPLAY SCREEN (1280x800 single-screen fit)
  // =========================================================================
  const safetyTone =
    snapshot.safetyMeter >= 65 ? '#10b981' : snapshot.safetyMeter >= 35 ? '#f59e0b' : '#ef4444';

  return (
    <div className="atos-lite-shell is-playing">
      {/* Top Lite HUD */}
      <header className="atos-lite-hud">
        <div className="atos-lite-hud-group">
          <button
            type="button"
            className="atos-lite-hud-btn"
            onClick={() => {
              controllerRef.current?.setPaused(true);
              voiceRef.current?.cancelAll();
              setScreen('SELECT');
            }}
          >
            ← ステージ選択
          </button>
          <span className="atos-lite-hud-title">{snapshot.stage.title}</span>
          <button
            type="button"
            className="atos-lite-scope-chip"
            onClick={() =>
              handleScopeChangeLive(controlScope === 'HYBRID' ? 'FULL_MANUAL' : 'HYBRID')
            }
            title="クリックして注目列車のみ / 全列車フル手動を切替"
          >
            {controlScope === 'HYBRID' ? '注目のみ' : 'フル手動'}
          </button>
        </div>

        <div className="atos-lite-hud-group">
          <div className="atos-lite-clock tabular">
            <strong>{snapshot.timestampStr}</strong>
            <span>残 {formatMmSs(snapshot.remainingSec)}</span>
          </div>

          <div className="atos-lite-meter">
            <span className="atos-lite-meter-lbl">安全度 {snapshot.safetyMeter}%</span>
            <div className="atos-lite-meter-track">
              <div
                className="atos-lite-meter-fill"
                style={{ width: `${snapshot.safetyMeter}%`, backgroundColor: safetyTone }}
              />
            </div>
          </div>

          <div className="atos-lite-goal tabular">
            発車 <strong>{snapshot.dispatchedCount}</strong> / {snapshot.targetDispatches}本
          </div>

          <div className="atos-lite-speed-group">
            <button
              type="button"
              className={`atos-lite-speed-btn${snapshot.paused ? ' is-active' : ''}`}
              onClick={() => {
                controllerRef.current?.setPaused(!snapshot.paused);
                setSnapshot(controllerRef.current?.getSnapshot() ?? snapshot);
              }}
            >
              {snapshot.paused ? '▶' : '❚❚'}
            </button>
            {[1, 2, 4].map((spd) => (
              <button
                key={spd}
                type="button"
                className={`atos-lite-speed-btn tabular${!snapshot.paused && Math.abs(snapshot.speedMultiplier - spd) < 0.1 ? ' is-active' : ''}`}
                onClick={() => {
                  controllerRef.current?.setPaused(false);
                  controllerRef.current?.setSpeedMultiplier(spd);
                  setSnapshot(controllerRef.current?.getSnapshot() ?? snapshot);
                }}
              >
                {spd}x
              </button>
            ))}
          </div>
        </div>

        <div className="atos-lite-hud-group">
          <button
            type="button"
            className="atos-lite-hud-btn"
            onClick={handleToggleMute}
          >
            {muted ? '消音' : '音声ON'}
          </button>
          <button
            type="button"
            className={`atos-lite-hud-btn${voiceSettingsOpen ? ' is-active' : ''}`}
            onClick={() => setVoiceSettingsOpen((v) => !v)}
          >
            無線設定
          </button>
          <button
            type="button"
            className="atos-lite-hud-btn is-pro"
            onClick={() => {
              controllerRef.current?.setPaused(true);
              voiceRef.current?.cancelAll();
              onSwitchToPro();
            }}
          >
            プロ版へ
          </button>
        </div>
      </header>

      {/* Main Split Workspace */}
      <main className="atos-lite-workspace">
        {/* Left: Box-Garden Diorama + contextual top banners */}
        <div className="atos-lite-stage-pane">
          {(snapshot.activeIncidentTitle || snapshot.stage.hasJunctionControl || snapshot.extraTrainAvailable) && (
            <div className="atos-lite-quick-bar">
              {snapshot.activeIncidentTitle && (
                <div className={`atos-lite-inc-banner${snapshot.activeIncidentSafetyLocked ? ' is-locked' : ''}`}>
                  <span>{snapshot.activeIncidentSafetyLocked ? '🔒 安全確認中' : '⚠ お知らせ'}</span>
                  <strong>{snapshot.activeIncidentTitle}</strong>
                  {snapshot.activeIncidentRemainingSec !== null && (
                    <span className="tabular">（残約{snapshot.activeIncidentRemainingSec}秒）</span>
                  )}
                </div>
              )}

              {snapshot.stage.hasJunctionControl && (
                <div className="atos-lite-junction-bar">
                  <span>蛇窪合流優先:</span>
                  {(
                    [
                      ['FIFO', '先着順'],
                      ['JO_PRIORITY', '横須賀優先'],
                      ['JS_PRIORITY', '湘南新宿優先'],
                    ] as Array<[JunctionPriorityMode, string]>
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      className={`atos-lite-mini-btn${snapshot.junctionPriorityMode === mode ? ' is-active' : ''}`}
                      onClick={() =>
                        handleAction({
                          id: `jn-${mode}`,
                          kind: 'SET_JUNCTION_PRIORITY',
                          junctionMode: mode,
                          label,
                          tone: 'sky',
                        })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}

              {snapshot.extraTrainAvailable && (
                <button
                  type="button"
                  className="atos-lite-mini-btn is-extra"
                  onClick={() =>
                    handleAction({
                      id: 'lite-extra',
                      kind: 'DISPATCH_EXTRA_LITE',
                      label: '臨時列車を出区',
                      tone: 'emerald',
                    })
                  }
                >
                  ＋ 臨時列車を出区（混雑 {snapshot.focusStationCrowdPct}%）
                </button>
              )}
            </div>
          )}

          <LiteDioramaCanvas
            snapshot={snapshot}
            selectedTrainId={selectedTrainId}
            onSelectTrain={setSelectedTrainId}
          />

          {toast && (
            <div className={`atos-lite-toast is-${toast.tone}`} role="status">
              {toast.text}
            </div>
          )}
        </div>

        {/* Right: Train Strips ("フライトストリップ" style) */}
        <aside className="atos-lite-strips-pane" aria-label="列車指令カード一覧">
          <div className="atos-lite-strips-head">
            <span>列車カード ({snapshot.strips.length})</span>
            <span className="tabular" style={{ fontSize: 11, color: '#475569' }}>
              スコア {snapshot.score.toLocaleString('ja-JP')} · 連続 {snapshot.streak}
            </span>
          </div>

          <div className="atos-lite-strips-scroll">
            {snapshot.strips.length === 0 ? (
              <div className="atos-lite-empty">
                まもなく次の列車が接近します。<br />
                {snapshot.stage.recommendedHint}
              </div>
            ) : (
              snapshot.strips.map((strip) => {
                const isSel = strip.trainId === selectedTrainId;
                const stressColor =
                  strip.stressPct >= 75
                    ? '#ef4444'
                    : strip.stressPct >= 45
                      ? '#f59e0b'
                      : '#0ea5e9';
                return (
                  <div
                    key={strip.trainId}
                    className={`atos-lite-strip is-${strip.phase}${isSel ? ' is-selected' : ''}`}
                    style={{ borderLeftColor: strip.lineColor }}
                    onClick={() => setSelectedTrainId(strip.trainId)}
                  >
                    <div className="atos-lite-strip-top">
                      <span
                        className="atos-lite-line-chip"
                        style={{
                          backgroundColor: strip.lineColor,
                          color: strip.lineId === 'JB' || strip.lineId === 'JY' ? '#0f172a' : '#ffffff',
                        }}
                      >
                        {strip.lineShortName}
                      </span>
                      <strong className="tabular">{strip.trainNumber}</strong>
                      <span className="atos-lite-strip-type">{strip.trainTypeJa}</span>
                      <span className="atos-lite-strip-dest">→ {strip.destinationName}</span>
                    </div>

                    <div className="atos-lite-strip-mid">
                      <span className={`atos-lite-phase-pill is-${strip.phase}`}>
                        {strip.phaseLabel}
                      </span>
                      <span className="atos-lite-plat-badge">{strip.assignedPlatformLabel}</span>
                      <span className={`atos-lite-delay${strip.delayMin >= 3 ? ' is-late' : ''}`}>
                        {strip.delayMin > 0 ? `+${strip.delayMin}分` : '定刻'}
                      </span>
                    </div>

                    <div className="atos-lite-stress-row">
                      <span>乗客待ちストレス</span>
                      <div className="atos-lite-stress-track">
                        <div
                          className="atos-lite-stress-fill"
                          style={{ width: `${strip.stressPct}%`, backgroundColor: stressColor }}
                        />
                      </div>
                      <span className="tabular">{strip.stressPct}%</span>
                    </div>

                    {strip.actions.length > 0 && (
                      <div className="atos-lite-strip-actions">
                        {strip.actions.map((act) => (
                          <button
                            key={act.id}
                            type="button"
                            className={`atos-lite-action-btn is-${act.tone}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleAction(act);
                            }}
                          >
                            <span>{act.label}</span>
                            {act.subLabel && <small>{act.subLabel}</small>}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>
      </main>

      {/* Bottom Radio Subtitle & Waveform Bar */}
      <footer className="atos-lite-radio-bar">
        <div className={`atos-lite-eq${subtitle.live ? ' is-speaking' : ''}`} aria-hidden="true">
          <i /><i /><i /><i />
        </div>
        <span className={`atos-lite-speaker ${spMeta.cls}`}>{spMeta.label}</span>
        <div className="atos-lite-subtitle-text">{subtitle.text}</div>
        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="atos-lite-hud-btn"
            onClick={handleTestDialogue}
          >
            掛け合いテスト
          </button>
          <button
            type="button"
            className={`atos-lite-hud-btn${historyOpen ? ' is-active' : ''}`}
            onClick={() => setHistoryOpen((v) => !v)}
          >
            履歴 ({snapshot.radioFeed.length})
          </button>
        </div>
      </footer>

      {/* Collapsible Radio History Drawer */}
      {historyOpen && (
        <div className="atos-lite-history-drawer" role="dialog" aria-label="無線交信履歴">
          <div className="atos-lite-history-head">
            <strong>無線交信ログ</strong>
            <button type="button" className="atos-lite-mini-btn" onClick={() => setHistoryOpen(false)}>
              閉じる
            </button>
          </div>
          <div className="atos-lite-history-list">
            {snapshot.radioFeed.map((m) => (
              <div key={m.id} className={`atos-lite-history-item tone-${m.tone}`}>
                <span className="tabular">{m.timestampStr}</span>
                <span className={`atos-lite-speaker ${SPEAKER_META[m.speakerRole].cls}`}>
                  {m.speakerLabel}
                </span>
                <span>{m.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Voice Quality Settings Modal/Popover */}
      {voiceSettingsOpen && (
        <div
          className="atos-lite-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setVoiceSettingsOpen(false);
          }}
        >
          <div className="atos-lite-modal" role="dialog" aria-label="無線音声クオリティ設定">
            <div className="atos-lite-modal-head">
              <strong>無線音声・読み上げクオリティ設定</strong>
              <button
                type="button"
                className="atos-lite-mini-btn"
                onClick={() => setVoiceSettingsOpen(false)}
              >
                閉じる
              </button>
            </div>
            <div className="atos-lite-modal-body">
              <label className="atos-lite-setting-row">
                <span>無線音声読み上げ（漢字アクセント保持・列番最適化）</span>
                <input
                  type="checkbox"
                  checked={voiceEnabled}
                  onChange={(e) => handleToggleVoice(e.target.checked)}
                />
              </label>

              <label className="atos-lite-setting-row">
                <span>マルチボイス自動配役（同品質帯の声のみを厳選）</span>
                <input
                  type="checkbox"
                  checked={multiVoice}
                  onChange={(e) => handleMultiVoice(e.target.checked)}
                />
              </label>

              <label className="atos-lite-setting-row">
                <span>読み上げ速度：<strong className="tabular">{voiceRate.toFixed(1)}x</strong></span>
                <input
                  type="range"
                  min={0.8}
                  max={1.4}
                  step={0.1}
                  value={voiceRate}
                  onChange={(e) => handleVoiceRate(Number(e.target.value))}
                />
              </label>

              <div className="atos-lite-voice-info">
                <div>検出された日本語音声：{availableVoices.length} 件</div>
                {availableVoices.length > 0 && (() => {
                  const top = availableVoices[0];
                  const tierLabel =
                    top.tier === 'NEURAL'
                      ? '高品質ニューラル'
                      : top.tier === 'HIGH'
                        ? '高品質'
                        : 'OS標準';
                  const tierCls =
                    top.tier === 'NEURAL'
                      ? 'is-neural'
                      : top.tier === 'HIGH'
                        ? 'is-high'
                        : 'is-standard';
                  const allStandard = availableVoices.every((v) => v.tier === 'STANDARD');
                  return (
                    <>
                      <div className="atos-lite-voice-top">
                        <span>自動選定トップ：{top.name}</span>
                        <span className={`atos-lite-voice-tier ${tierCls}`}>{tierLabel}</span>
                      </div>
                      {allStandard && (
                        <div className="atos-lite-voice-tip">
                          ※ 現在の音声はOS標準のため抑揚が硬くなりやすいです。Microsoft Edge（Nanami/Keita Natural）、Google Chrome（Google 日本語）、または下のローカル連携（VOICEVOX / AivisSpeech）を使うと劇的に自然になります。
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>

              {availableVoices.length >= 2 && (
                <div className="atos-lite-voice-roles" aria-label="役職別の声割り当て">
                  {(
                    [
                      ['DISPATCH', '指令'],
                      ['DRIVER', '運転士'],
                      ['CONDUCTOR', '車掌'],
                      ['STATION', '駅長'],
                      ['ATOS', 'ATOS'],
                    ] as Array<[SpeechQueueItem['speakerRole'], string]>
                  ).map(([roleKey, roleLabel]) => (
                    <label key={roleKey} className="atos-lite-voice-role-item">
                      <span>{roleLabel}</span>
                      <select
                        value={roleOverrides[roleKey] ?? ''}
                        onChange={(e) => handleRoleVoiceOverride(roleKey, e.target.value)}
                      >
                        <option value="">自動（高品質優先）</option>
                        {availableVoices.map((v) => (
                          <option key={v.voiceURI} value={v.voiceURI}>
                            {v.name} ({v.tier === 'NEURAL' ? '高品質N' : v.tier === 'HIGH' ? '高品質' : '標準'})
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              )}

              <div className="atos-lite-voicevox-box">
                <label className="atos-lite-setting-row">
                  <span>ローカル高自然音声連携（VOICEVOX / AivisSpeech・初期OFF）</span>
                  <input
                    type="checkbox"
                    checked={voicevoxEnabled}
                    onChange={(e) => handleVoicevoxChange(e.target.checked, voicevoxUrl)}
                  />
                </label>
                {voicevoxEnabled && (
                  <>
                    <div className="atos-lite-voice-presets">
                      <button
                        type="button"
                        className={`atos-lite-voice-preset-btn${voicevoxUrl.includes(':50021') ? ' is-active' : ''}`}
                        onClick={() => handleVoicevoxChange(true, 'http://127.0.0.1:50021')}
                      >
                        VOICEVOX :50021
                      </button>
                      <button
                        type="button"
                        className={`atos-lite-voice-preset-btn${voicevoxUrl.includes(':10101') ? ' is-active' : ''}`}
                        onClick={() => handleVoicevoxChange(true, 'http://127.0.0.1:10101')}
                      >
                        AivisSpeech :10101
                      </button>
                      <button
                        type="button"
                        className="atos-lite-voice-preset-btn"
                        disabled={voicevoxTestState.testing}
                        onClick={() => {
                          void handleTestVoicevoxConnection();
                        }}
                      >
                        {voicevoxTestState.testing ? '確認中…' : '接続テスト'}
                      </button>
                    </div>
                    <input
                      type="text"
                      className="atos-lite-text-input"
                      value={voicevoxUrl}
                      onChange={(e) => handleVoicevoxChange(true, e.target.value)}
                      placeholder="http://127.0.0.1:50021"
                    />
                    <label className="atos-lite-setting-row" style={{ fontSize: 11, fontWeight: 600 }}>
                      <span>無線帯域フィルター（VHF無線っぽさを付加）</span>
                      <input
                        type="checkbox"
                        checked={voicevoxRadioFilter}
                        onChange={(e) =>
                          handleVoicevoxChange(true, voicevoxUrl, e.target.checked)
                        }
                      />
                    </label>
                    {voicevoxTestState.message && (
                      <div
                        className={`atos-lite-voice-status ${voicevoxTestState.ok ? 'is-ok' : 'is-err'}`}
                      >
                        {voicevoxTestState.message}
                      </div>
                    )}
                  </>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="atos-lite-btn is-primary"
                  onClick={handleTestDialogue}
                >
                  無線掛け合いテスト（指令→運転士）
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Stage Result Modal */}
      {snapshot.result && (
        <div className="atos-lite-modal-backdrop">
          <div className="atos-lite-modal is-result" role="dialog" aria-label="ステージ結果">
            <div className="atos-lite-result-stars">
              {'★'.repeat(snapshot.result.stars)}{'☆'.repeat(3 - snapshot.result.stars)}
            </div>
            <h2>
              {snapshot.result.cleared ? '勤務クリア！' : '勤務終了'}（評価 {snapshot.result.grade}）
            </h2>
            <p className="atos-lite-result-comment">{snapshot.result.summaryComment}</p>
            <div className="atos-lite-result-kpis">
              <div>
                <span>発車本数</span>
                <strong>{snapshot.result.dispatchedCount} / {snapshot.result.targetDispatches}本</strong>
              </div>
              <div>
                <span>定刻発車</span>
                <strong>{snapshot.result.onTimeDispatches}本</strong>
              </div>
              <div>
                <span>安全度残り</span>
                <strong>{snapshot.result.safetyMeter}%</strong>
              </div>
              <div>
                <span>スコア</span>
                <strong>{snapshot.result.score.toLocaleString('ja-JP')}</strong>
              </div>
            </div>
            <div className="atos-lite-result-actions">
              <button
                type="button"
                className="atos-lite-btn is-secondary"
                onClick={() => startStage(snapshot.stage)}
              >
                もう一度遊ぶ
              </button>
              {snapshot.result.cleared && nextStage && (
                <button
                  type="button"
                  className="atos-lite-btn is-primary"
                  onClick={() => startStage(nextStage)}
                >
                  次のステージ ({nextStage.code})
                </button>
              )}
              <button
                type="button"
                className="atos-lite-btn is-pro-switch"
                onClick={onSwitchToPro}
              >
                本格プロ版で遊ぶ
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default LiteApp;
