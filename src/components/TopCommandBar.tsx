/**
 * TOKYO ATOS-23 — Top Command Bar (src/components/TopCommandBar.tsx)
 * Sleek ~54px JR East control-room header bar with digital clock, playback speeds,
 * weather chip, KPI readouts, audio popover, modal triggers, and conditional alert ticker.
 */

import React, { useEffect, useRef, useState } from 'react';
import type { SoundCategory, SoundSettings } from '../audio/soundEngine';
import type {
  IncidentState,
  KpiSnapshot,
  LightingOverride,
  ScenarioDef,
  TimeOfDayPhase,
  WeatherCondition,
  WeatherState,
} from '../sim/types';

export const SPEED_STEPS = [0.5, 1, 2, 5, 10, 20] as const;

export interface TopCommandBarProps {
  mode: 'SCENARIO' | 'FREE';
  scenario: ScenarioDef | null;
  timestampStr: string;
  paused: boolean;
  speedMultiplier: number;
  weather: WeatherState;
  kpi: KpiSnapshot;
  activeAlertText: string | null;
  incidents: IncidentState[];
  soundSettings: SoundSettings;
  onTogglePause: () => void;
  onSetSpeed: (mult: number) => void;
  onSetLighting: (override: LightingOverride) => void;
  onToggleMute: () => void;
  onSetVolume: (volume: number) => void;
  onToggleSoundCategory: (category: SoundCategory, enabled: boolean) => void;
  onOpenScenarioModal: () => void;
  onOpenManualIncident: () => void;
  onOpenTutorial: () => void;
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
  scenario,
  timestampStr,
  paused,
  speedMultiplier,
  weather,
  kpi,
  activeAlertText,
  incidents,
  soundSettings,
  onTogglePause,
  onSetSpeed,
  onSetLighting,
  onToggleMute,
  onSetVolume,
  onToggleSoundCategory,
  onOpenScenarioModal,
  onOpenManualIncident,
  onOpenTutorial,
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
    topIncident?.severity === 'CRITICAL' || kpi.faultedTrains > 0
      ? 'is-danger'
      : activeIncidents.length > 0 || kpi.delayedTrains >= 8
        ? 'is-warn'
        : '';

  const onTimeTone =
    kpi.onTimeRatePct >= 85 ? 'is-ok' : kpi.onTimeRatePct >= 65 ? 'is-warn' : 'is-danger';
  const delayTone =
    kpi.avgDelayMin < 2.0 ? 'is-ok' : kpi.avgDelayMin < 5.0 ? 'is-warn' : 'is-danger';
  const relTone =
    kpi.reliabilityScore >= 80 ? 'is-ok' : kpi.reliabilityScore >= 60 ? 'is-warn' : 'is-danger';

  const scenarioShortTitle = scenario
    ? scenario.title.replace(/^【[^】]+】/, '')
    : '全11路線 フリー運行';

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
            title="クリックしてシナリオ・フリーモードを切替"
          >
            <span className={`atos-scenario-diff ${mode === 'FREE' ? 'is-free' : ''}`}>
              {mode === 'SCENARIO' ? scenario?.difficulty ?? '業務' : 'フリー'}
            </span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {scenarioShortTitle}
            </span>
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

          <div className="atos-topbar-divider" />

          <div className="atos-seg-group" role="group" aria-label="再生速度制御">
            <button
              type="button"
              className={`atos-seg-btn ${paused ? 'is-paused' : 'is-active'}`}
              onClick={onTogglePause}
              title="一時停止 / 再開 (Space)"
            >
              {paused ? '▶ 再開' : '❚❚ 停止'}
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
            <span>{Math.round(weather.windSpeedMs * 10) / 10}m/s</span>
            <span>{Math.round(weather.precipitationMmH)}mm/h</span>
          </div>

          <div className="atos-kpi-strip">
            <div className="atos-kpi-item" title="定時運行率（遅延2分未満）">
              <span className="atos-kpi-label">定時率</span>
              <span className={`atos-kpi-value ${onTimeTone}`}>
                {kpi.onTimeRatePct.toFixed(1)}%
              </span>
            </div>
            <div className="atos-kpi-item" title="全列車平均遅延">
              <span className="atos-kpi-label">平均遅延</span>
              <span className={`atos-kpi-value ${delayTone}`}>
                {kpi.avgDelayMin.toFixed(1)}分
              </span>
            </div>
            <div className="atos-kpi-item" title="現在稼働中の編成数">
              <span className="atos-kpi-label">運行本数</span>
              <span className="atos-kpi-value">{kpi.activeTrains}</span>
            </div>
            <div className="atos-kpi-item" title="総合信頼度スコア">
              <span className="atos-kpi-label">信頼度</span>
              <span className={`atos-kpi-value ${relTone}`}>{kpi.reliabilityScore}</span>
            </div>
          </div>
        </div>

        {/* Right Actions */}
        <div className="atos-topbar-section">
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
                title="音量・音響カテゴリ設定"
                aria-expanded={soundOpen}
              >
                ▾
              </button>
            </div>

            {soundOpen && (
              <div className="atos-sound-popover" role="dialog" aria-label="音響設定">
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
                <div style={{ borderTop: '1px solid var(--atos-border)', paddingTop: 6, display: 'flex', flexDirection: 'column', gap: 5 }}>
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
              </div>
            )}
          </div>

          <button
            type="button"
            className="atos-btn atos-btn--sm atos-btn--warn"
            onClick={onOpenManualIncident}
            title="手動で輸送障害・気象変更を投入"
          >
            障害投入
          </button>

          <button
            type="button"
            className="atos-btn atos-btn--sm"
            onClick={onOpenScenarioModal}
            title="承認済みシナリオ・フリーモード切替"
          >
            シナリオ切替
          </button>

          <button
            type="button"
            className="atos-btn atos-btn--sm atos-btn--ghost"
            onClick={onOpenTutorial}
            title="操作ガイド・キーボードショートカット (?)"
          >
            ガイド ?
          </button>
        </div>
      </header>

      {/* Conditional Secondary Alert Ticker */}
      {(activeAlertText || topIncident) && (
        <button
          type="button"
          className={`atos-alert-ticker ${
            topIncident && (topIncident.severity === 'MEDIUM' || topIncident.severity === 'LOW')
              ? 'is-warn'
              : ''
          }`}
          onClick={() => {
            if (topIncident) onFocusIncident(topIncident);
          }}
          title="クリックして障害発生地点へフォーカス"
        >
          <span className="atos-alert-ticker-left">
            <span className="atos-alert-ticker-tag">
              {topIncident?.protectionRadioActive
                ? '防護無線'
                : topIncident?.severity === 'CRITICAL'
                  ? '緊急障害'
                  : '異常情報'}
            </span>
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
