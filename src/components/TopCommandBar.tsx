/**
 * TOKYO ATOS-23 — Top Command Bar (src/components/TopCommandBar.tsx)
 * Sleek ~54px JR East control-room header bar with digital clock, playback speeds,
 * weather chip, score/combo/trust/crowd KPI readouts, audio & voice popover,
 * modal triggers, and conditional clickable alert ticker.
 */

import React, { useEffect, useRef, useState } from 'react';
import type { SoundCategory, SoundSettings } from '../audio/soundEngine';
import type {
  EndlessStatus,
  IncidentState,
  KpiSnapshot,
  LightingOverride,
  RandomIncidentStatus,
  SafetyGuardLevel,
  ScenarioDef,
  ShiftKind,
  TimeOfDayPhase,
  WeatherCondition,
  WeatherState,
} from '../sim/types';
import { RANDOM_FREQUENCY_META } from '../sim/randomIncidents';

export const SPEED_STEPS = [0.5, 1, 2, 5, 10, 20] as const;

export interface VoiceSettingsView {
  enabled: boolean;
  volume: number;
  rate: number;
  supported: boolean;
  selectedVoiceName?: string | null;
}

export interface TopCommandBarProps {
  mode: 'SCENARIO' | 'FREE' | 'ENDLESS';
  shiftKind?: ShiftKind;
  endless?: EndlessStatus | null;
  randomIncidents?: RandomIncidentStatus;
  scenario: ScenarioDef | null;
  timestampStr: string;
  paused: boolean;
  speedMultiplier: number;
  weather: WeatherState;
  kpi: KpiSnapshot;
  activeAlertText: string | null;
  incidents: IncidentState[];
  soundSettings: SoundSettings;
  voiceSettings?: VoiceSettingsView;
  safetyGuardLevel?: SafetyGuardLevel;
  onSetSafetyGuardLevel?: (level: SafetyGuardLevel) => void;
  onTogglePause: () => void;
  onSetSpeed: (mult: number) => void;
  autoSlowdownEnabled?: boolean;
  onToggleAutoSlowdown?: (enabled: boolean) => void;
  onSkipToNextEvent?: () => void;
  onSetLighting: (override: LightingOverride) => void;
  onToggleMute: () => void;
  onSetVolume: (volume: number) => void;
  onToggleSoundCategory: (category: SoundCategory, enabled: boolean) => void;
  onToggleVoiceEnabled?: (enabled: boolean) => void;
  onSetVoiceRate?: (rate: number) => void;
  onTestVoice?: () => void;
  onFocusCrowdedStation?: () => void;
  onOpenScenarioModal: () => void;
  onOpenManualIncident: () => void;
  onOpenTutorial: () => void;
  onOpenShiftReport?: () => void;
  onFocusIncident: (incident: IncidentState) => void;
}

const PHASE_META: Record<TimeOfDayPhase, { label: string; cls: string }> = {
  DAWN: { label: '朝', cls: 'is-dawn' },
  DAY: { label: '昼', cls: 'is-day' },
  DUSK: { label: '夕', cls: 'is-dusk' },
  NIGHT: { label: '夜', cls: 'is-night' },
};

const WEATHER_LABELS: Record<WeatherCondition, string> = {
  CLEAR: '晴',
  CLOUDY: '曇',
  RAIN: '雨',
  HEAVY_RAIN: '豪雨',
  HIGH_WIND: '強風',
  STORM: '嵐',
};

const LIGHTING_OPTIONS: Array<{ value: LightingOverride; label: string }> = [
  { value: 'AUTO', label: '自動' },
  { value: 'DAY', label: '昼' },
  { value: 'NIGHT', label: '夜' },
];

export const TopCommandBar: React.FC<TopCommandBarProps> = ({
  mode,
  shiftKind,
  endless,
  randomIncidents,
  scenario,
  timestampStr,
  paused,
  speedMultiplier,
  weather,
  kpi,
  activeAlertText,
  incidents,
  soundSettings,
  voiceSettings,
  safetyGuardLevel = 'APPRENTICE',
  onSetSafetyGuardLevel,
  onTogglePause,
  onSetSpeed,
  autoSlowdownEnabled = true,
  onToggleAutoSlowdown,
  onSkipToNextEvent,
  onSetLighting,
  onToggleMute,
  onSetVolume,
  onToggleSoundCategory,
  onToggleVoiceEnabled,
  onSetVoiceRate,
  onTestVoice,
  onFocusCrowdedStation,
  onOpenScenarioModal,
  onOpenManualIncident,
  onOpenTutorial,
  onOpenShiftReport,
  onFocusIncident,
}) => {
  const [soundOpen, setSoundOpen] = useState(false);
  const soundWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!soundOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (soundWrapRef.current && !soundWrapRef.current.contains(e.target as Node)) {
        setSoundOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [soundOpen]);

  const activeIncidents = incidents.filter((inc) => inc.active && !inc.resolved);
  const severityRank: Record<IncidentState['severity'], number> = {
    CRITICAL: 4,
    HIGH: 3,
    MEDIUM: 2,
    LOW: 1,
  };
  const topIncident =
    activeIncidents.length > 0
      ? [...activeIncidents].sort((a, b) => severityRank[b.severity] - severityRank[a.severity])[0]
      : null;
  const hasProtectionRadio = activeIncidents.some((inc) => inc.protectionRadioActive);
  const hasSafetyHold = activeIncidents.some(
    (inc) => Boolean(inc.requiresSafetyClearance) && !inc.safetyCleared,
  );

  const phaseMeta = PHASE_META[weather.timeOfDayPhase];
  const weatherTone =
    weather.condition === 'STORM' || weather.windSpeedMs >= 25 || weather.precipitationMmH >= 30
      ? 'is-danger'
      : weather.condition === 'HIGH_WIND' ||
          weather.condition === 'HEAVY_RAIN' ||
          weather.condition === 'RAIN' ||
          weather.windSpeedMs >= 16
        ? 'is-warn'
        : '';

  const lampClass =
    topIncident?.severity === 'CRITICAL' || kpi.faultedTrains > 0 || kpi.entryRestrictedStations > 0
      ? 'is-danger'
      : activeIncidents.length > 0 || kpi.delayedTrains >= 8 || kpi.crowdedStations > 0
        ? 'is-warn'
        : '';

  const onTimeTone =
    kpi.onTimeRatePct >= 85 ? 'is-ok' : kpi.onTimeRatePct >= 65 ? 'is-warn' : 'is-danger';
  const delayTone =
    kpi.avgDelayMin < 2.0 ? 'is-ok' : kpi.avgDelayMin < 5.0 ? 'is-warn' : 'is-danger';

  const trustValue = Math.max(0, Math.min(100, Math.round(kpi.trustScore)));
  const trustColor = trustValue >= 60 ? '#10B981' : trustValue >= 30 ? '#F59E0B' : '#EF4444';
  const trustTone = trustValue >= 60 ? 'is-ok' : trustValue >= 30 ? 'is-warn' : 'is-danger';

  const crowdedTotal = kpi.crowdedStations + kpi.entryRestrictedStations;
  const crowdChipTone =
    kpi.entryRestrictedStations > 0
      ? 'is-danger'
      : kpi.crowdedStations > 0
        ? 'is-warn'
        : '';

  const endlessElapsed = endless?.elapsedSec ?? 0;
  const endlessClock = `${String(Math.floor(endlessElapsed / 60)).padStart(2, '0')}:${String(endlessElapsed % 60).padStart(2, '0')}`;
  const randomFreq = randomIncidents?.config.frequency ?? 'OFF';

  const scenarioBadgeText =
    mode === 'ENDLESS'
      ? `Lv.${endless?.threatLevel ?? 1} · ${endlessClock}`
      : scenario
        ? `${scenario.code} ${scenario.title}`
        : randomFreq !== 'OFF'
          ? `全11路線 (ランダム:${RANDOM_FREQUENCY_META[randomFreq].shortLabel})`
          : '全11路線 フリー運行';
  const scenarioBadgeTooltip =
    mode === 'ENDLESS'
      ? 'エンドレスシフト（耐久運行管理） — クリックしてモード切替'
      : scenario
        ? `${scenario.code} ${scenario.title} — ${scenario.subtitle}`
        : 'クリックしてシナリオ・デイリー・エンドレス・フリーモードを切替';
  const diffLabel =
    mode === 'ENDLESS'
      ? 'エンドレス'
      : shiftKind === 'DAILY' || scenario?.isDaily
        ? 'デイリー'
        : mode === 'SCENARIO'
          ? scenario?.difficulty ?? '業務'
          : 'フリー';
  const diffChipClass =
    mode === 'ENDLESS'
      ? 'is-endless'
      : shiftKind === 'DAILY' || scenario?.isDaily
        ? 'is-daily'
        : mode === 'FREE'
          ? 'is-free'
          : '';

  return (
    <div className="atos-topbar-wrap">
      <header className="atos-topbar">
        {/* Left: Brand & Active Scenario */}
        <div className="atos-topbar-brand-group">
          <div className="atos-brand">
            <span className={`atos-brand-lamp ${lampClass}`} aria-hidden="true" />
            <span className="atos-brand-title">ATOS-23</span>
          </div>

          <button
            type="button"
            className="atos-scenario-badge"
            onClick={onOpenScenarioModal}
            title={scenarioBadgeTooltip}
          >
            <span className={`atos-scenario-diff ${diffChipClass}`}>
              {diffLabel}
            </span>
            <span className="atos-scenario-title-clip">{scenarioBadgeText}</span>
          </button>
        </div>

        {/* Clock, Phase, Lighting & Playback */}
        <div className="atos-topbar-section">
          <div className="atos-clock-box">
            <span className="atos-clock-time" aria-label="指令時計">
              {timestampStr}
            </span>
            <span className={`atos-phase-chip ${phaseMeta.cls}`}>{phaseMeta.label}</span>
          </div>

          <div className="atos-seg-group" role="group" aria-label="照明モード切替">
            {LIGHTING_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`atos-seg-btn ${weather.lightingOverride === opt.value ? 'is-active' : ''}`}
                onClick={() => onSetLighting(opt.value)}
                title={`マップ照明: ${opt.label}`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="atos-topbar-divider atos-hide-narrow" />

          <div className="atos-seg-group" role="group" aria-label="再生速度制御">
            <button
              type="button"
              className={`atos-seg-btn ${paused ? 'is-paused' : 'is-active'}`}
              onClick={onTogglePause}
              title="一時停止 / 再開 (Space)"
            >
              <span className="atos-play-label-full">{paused ? '▶ 再開' : '❚❚ 停止'}</span>
              <span className="atos-play-label-short">{paused ? '▶' : '❚❚'}</span>
            </button>
            {SPEED_STEPS.map((spd, idx) => (
              <button
                key={spd}
                type="button"
                className={`atos-seg-btn tabular ${!paused && speedMultiplier === spd ? 'is-active' : ''}`}
                onClick={() => onSetSpeed(spd)}
                title={`速度倍率 ${spd}x (キー ${idx + 1})`}
              >
                {spd}x
              </button>
            ))}
          </div>

          <div className="atos-seg-group" role="group" aria-label="イベント進行支援">
            <button
              type="button"
              className="atos-seg-btn atos-skip-btn"
              data-tour="skip-event"
              onClick={() => onSkipToNextEvent?.()}
              disabled={!onSkipToNextEvent}
              title="次のイベントまで早送り (F)"
            >
              ⏭ 次事象
            </button>
            <button
              type="button"
              className={`atos-seg-btn atos-autoslow-btn ${autoSlowdownEnabled ? 'is-active' : ''}`}
              aria-pressed={autoSlowdownEnabled}
              onClick={() => onToggleAutoSlowdown?.(!autoSlowdownEnabled)}
              disabled={!onToggleAutoSlowdown}
              title="倍速時に要請・障害・規制が発生したら自動で1xへ減速"
            >
              <span
                className={`atos-autoslow-dot ${autoSlowdownEnabled ? 'is-on' : ''}`}
                aria-hidden="true"
              />
              自動減速
            </button>
          </div>
        </div>

        {/* Weather & Compact KPI Strip */}
        <div className="atos-topbar-section">
          <div
            className={`atos-weather-chip tabular ${weatherTone}`}
            title="現在の気象状況（クリックで気象・障害設定）"
            onClick={onOpenManualIncident}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenManualIncident();
              }
            }}
            style={{ cursor: 'pointer' }}
          >
            <strong style={{ fontFamily: 'var(--atos-font-sans)' }}>
              {WEATHER_LABELS[weather.condition]}
            </strong>
            <span>{Math.round(weather.windSpeedMs)}m/s</span>
            <span className="atos-hide-narrow">{Math.round(weather.precipitationMmH)}mm/h</span>
          </div>

          <div className="atos-kpi-strip">
            <div className="atos-kpi-item" title="定時運行率（遅延2分未満）">
              <span className="atos-kpi-label">定時率</span>
              <span className={`atos-kpi-value ${onTimeTone}`}>
                {kpi.onTimeRatePct.toFixed(0)}%
              </span>
            </div>
            <div className="atos-kpi-item" title="全列車平均遅延">
              <span className="atos-kpi-label">平均遅延</span>
              <span className={`atos-kpi-value ${delayTone}`}>
                {kpi.avgDelayMin.toFixed(1)}分
              </span>
            </div>
            <div className="atos-kpi-item atos-hide-compact-kpi" title="現在稼働中の編成数">
              <span className="atos-kpi-label">本数</span>
              <span className="atos-kpi-value">{kpi.activeTrains}</span>
            </div>
            <div
              className="atos-kpi-item atos-kpi-score"
              role={onOpenShiftReport ? 'button' : undefined}
              tabIndex={onOpenShiftReport ? 0 : undefined}
              style={onOpenShiftReport ? { cursor: 'pointer' } : undefined}
              title={`指令スコア / 最大コンボ ×${kpi.maxCombo}（クリックで運行推移・因果レポートを表示）`}
              onClick={() => onOpenShiftReport?.()}
              onKeyDown={(e) => {
                if (onOpenShiftReport && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onOpenShiftReport();
                }
              }}
            >
              <span className="atos-kpi-label">スコア</span>
              <span className="atos-kpi-value atos-score-combo-line">
                <span>{kpi.scorePoints.toLocaleString('ja-JP')}</span>
                {kpi.combo >= 2 && (
                  <span className="atos-combo-badge tabular">x{kpi.combo}</span>
                )}
              </span>
            </div>
            <div className="atos-kpi-item atos-kpi-trust" title="信頼度（0でシフト失敗）">
              <span className="atos-kpi-label">
                信頼度 <strong className={`tabular ${trustTone}`}>{trustValue}</strong>
              </span>
              <span className="atos-trust-track" aria-hidden="true">
                <span
                  className="atos-trust-fill"
                  style={{ width: `${trustValue}%`, backgroundColor: trustColor }}
                />
              </span>
            </div>
          </div>

          <button
            type="button"
            className={`atos-crowd-chip tabular ${crowdChipTone}`}
            onClick={() => onFocusCrowdedStation?.()}
            title={`混雑駅 ${kpi.crowdedStations} / 入場規制 ${kpi.entryRestrictedStations}（クリックで最混雑駅へ移動）`}
          >
            <span>混雑駅</span>
            <strong>{crowdedTotal}</strong>
          </button>
        </div>

        {/* Right Actions */}
        <div className="atos-topbar-section">
          {onSetSafetyGuardLevel && (
            <div
              className="atos-seg-group atos-safety-mode-group"
              role="group"
              aria-label="安全操作ガード切替"
              title="安全確認未完了時の保護レベル：見習い（ロック）/ 標準（0.8秒長押しカバー）/ 熟練（即実行）"
            >
              {(
                [
                  { id: 'APPRENTICE', label: '見習い', tip: '見習い：安全確認中は物理ロックし、理由と残時間を表示' },
                  { id: 'STANDARD', label: '標準', tip: '標準：危険操作は0.8秒長押しカバー突破で強行（誤操作防止）' },
                  { id: 'EXPERT', label: '熟練', tip: '熟練：警告表示の上、1クリックで即実行（一発アウト注意）' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`atos-seg-btn ${
                    safetyGuardLevel === opt.id
                      ? opt.id === 'EXPERT'
                        ? 'is-danger-active'
                        : 'is-active'
                      : ''
                  }`}
                  aria-pressed={safetyGuardLevel === opt.id}
                  title={opt.tip}
                  onClick={() => onSetSafetyGuardLevel(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <div className="atos-sound-wrap" ref={soundWrapRef}>
            <div className="atos-seg-group">
              <button
                type="button"
                className={`atos-seg-btn ${soundSettings.muted ? 'is-paused' : 'is-active'}`}
                onClick={onToggleMute}
                title={soundSettings.muted ? 'ミュート解除' : 'ミュート'}
              >
                {soundSettings.muted ? '消音' : '音声'}
              </button>
              <button
                type="button"
                className={`atos-seg-btn ${soundOpen ? 'is-active' : ''}`}
                onClick={() => setSoundOpen((prev) => !prev)}
                title="音量・音響・無線読み上げ設定"
                aria-expanded={soundOpen}
              >
                ▾
              </button>
            </div>

            {soundOpen && (
              <div className="atos-sound-popover" role="dialog" aria-label="音響・無線読み上げ設定">
                <div className="atos-sound-row">
                  <span style={{ fontWeight: 700 }}>主音量</span>
                  <span className="tabular">{Math.round(soundSettings.volume * 100)}%</span>
                </div>
                <input
                  type="range"
                  className="atos-sound-slider"
                  min={0}
                  max={100}
                  value={Math.round(soundSettings.volume * 100)}
                  onChange={(e) => onSetVolume(Number(e.target.value) / 100)}
                  aria-label="主音量"
                />

                <div className="atos-sound-section">
                  {(
                    [
                      ['alarms', '警報・防護無線'],
                      ['operations', '操作音・進路鎖錠'],
                      ['atos', 'ATOSチャイム・無線'],
                    ] as Array<[SoundCategory, string]>
                  ).map(([key, label]) => (
                    <label key={key} className="atos-sound-row" style={{ cursor: 'pointer' }}>
                      <span>{label}</span>
                      <input
                        type="checkbox"
                        checked={soundSettings.categories[key]}
                        onChange={(e) => onToggleSoundCategory(key, e.target.checked)}
                      />
                    </label>
                  ))}
                </div>

                {voiceSettings && (
                  <div className="atos-sound-section">
                    <label className="atos-sound-row" style={{ cursor: voiceSettings.supported ? 'pointer' : 'default' }}>
                      <span style={{ fontWeight: 700 }}>無線音声読み上げ</span>
                      <input
                        type="checkbox"
                        checked={voiceSettings.enabled}
                        disabled={!voiceSettings.supported}
                        onChange={(e) => onToggleVoiceEnabled?.(e.target.checked)}
                      />
                    </label>

                    {!voiceSettings.supported ? (
                      <div className="atos-voice-unsupported">
                        非対応ブラウザ（Web Speech API利用不可）
                      </div>
                    ) : (
                      <>
                        <div className="atos-sound-row">
                          <span>読み上げ速度</span>
                          <span className="tabular">{voiceSettings.rate.toFixed(1)}x</span>
                        </div>
                        <input
                          type="range"
                          className="atos-sound-slider"
                          min={0.8}
                          max={1.4}
                          step={0.1}
                          value={voiceSettings.rate}
                          onChange={(e) => onSetVoiceRate?.(Number(e.target.value))}
                          aria-label="読み上げ速度"
                        />
                        {voiceSettings.selectedVoiceName && (
                          <div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            音声: {voiceSettings.selectedVoiceName}
                          </div>
                        )}
                        <button
                          type="button"
                          className="atos-btn atos-btn--xs atos-btn--active"
                          onClick={() => onTestVoice?.()}
                        >
                          音声テスト
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="atos-btn atos-btn--sm atos-btn--warn"
            onClick={onOpenManualIncident}
            title="手動で輸送障害・気象変更を投入"
          >
            <span className="atos-btn-label-full">障害投入</span>
            <span className="atos-btn-label-short">障害</span>
          </button>

          <button
            type="button"
            className="atos-btn atos-btn--sm"
            onClick={onOpenScenarioModal}
            title="承認済みシナリオ・フリーモード切替"
          >
            <span className="atos-btn-label-full">シナリオ切替</span>
            <span className="atos-btn-label-short">切替</span>
          </button>

          <button
            type="button"
            className="atos-btn atos-btn--sm atos-btn--ghost"
            onClick={onOpenTutorial}
            title="操作ガイド・キーボードショートカット (?)"
          >
            ?
          </button>
        </div>
      </header>

      {/* Conditional Secondary Alert Ticker */}
      {(activeAlertText || topIncident) && (
        <button
          type="button"
          className={`atos-alert-ticker ${
            !hasProtectionRadio &&
            !hasSafetyHold &&
            topIncident &&
            (topIncident.severity === 'MEDIUM' || topIncident.severity === 'LOW')
              ? 'is-warn'
              : ''
          }`}
          onClick={() => {
            if (topIncident) onFocusIncident(topIncident);
          }}
          title="クリックして障害発生地点へフォーカス"
        >
          <span className="atos-alert-ticker-left">
            {hasProtectionRadio && (
              <span className="atos-alert-ticker-tag atos-alert-ticker-tag--crimson">
                防護無線発報中
              </span>
            )}
            {hasSafetyHold && (
              <span className="atos-alert-ticker-tag atos-alert-ticker-tag--crimson">
                現場確認中・再開厳禁
              </span>
            )}
            {!hasProtectionRadio && !hasSafetyHold && (
              <span className="atos-alert-ticker-tag">
                {topIncident?.severity === 'CRITICAL' ? '緊急障害' : '異常情報'}
              </span>
            )}
            <span className="atos-alert-ticker-text">
              {activeAlertText ?? topIncident?.title ?? ''}
            </span>
          </span>
          <span className="atos-alert-ticker-meta tabular">
            {activeIncidents.length > 1 && <span>他 {activeIncidents.length - 1} 件発生中</span>}
            <span>クリックで現地表示 →</span>
          </span>
        </button>
      )}
    </div>
  );
};

export default TopCommandBar;
