/**
 * TOKYO ATOS-23 — Scenario Selector, Manual Incident/Weather Injector & Result Modal
 * (src/components/IncidentControlModal.tsx)
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { LINE_ORDER, LINES } from '../sim/data/lines';
import {
  FREE_MODE_PRESETS,
  MANUAL_INCIDENT_TEMPLATES,
  SCENARIOS,
} from '../sim/data/scenarios';
import { STATIONS } from '../sim/data/stations';
import { formatClockHHMM } from '../sim/engine';
import {
  CAREER_MEDALS,
  CAREER_RANKS,
  getCareerRankProgress,
  getRankById,
  SCENARIO_RECOMMENDED_RANKS,
} from '../sim/career';
import {
  DEFAULT_RANDOM_INCIDENT_CONFIG,
  RANDOM_FREQUENCY_META,
  RANDOM_FREQUENCY_ORDER,
  RANDOM_IMPACT_META,
  RANDOM_IMPACT_ORDER,
} from '../sim/randomIncidents';
import type {
  CareerProfile,
  CareerShiftOutcome,
  EndlessConfig,
  FreeModeConfig,
  IncidentType,
  KpiSnapshot,
  LightingOverride,
  LineId,
  ManualIncidentInput,
  RandomIncidentConfig,
  RandomIncidentFrequency,
  RandomIncidentImpact,
  RandomIncidentStatus,
  ScenarioBestRecord,
  ScenarioDef,
  ScenarioGrade,
  ScenarioResult,
  ShiftCausalReport,
  TimePeriod,
  WeatherCondition,
  WeatherState,
} from '../sim/types';

export type IncidentModalMode =
  | 'SCENARIO_SELECT'
  | 'MANUAL_INCIDENT'
  | 'SCENARIO_RESULT'
  | 'SHIFT_REPORT'
  | 'CAREER';

export interface IncidentControlModalProps {
  mode: IncidentModalMode | null;
  currentScenarioId: string | null;
  scenarioResult: ScenarioResult | null;
  currentWeather: WeatherState;
  bestRecords?: Record<string, ScenarioBestRecord>;
  doorReopenCount?: number;
  liveShiftReport?: ShiftCausalReport | null;
  liveKpi?: KpiSnapshot;
  currentScenarioTitle?: string | null;
  careerProfile?: CareerProfile;
  lastCareerOutcome?: CareerShiftOutcome | null;
  randomIncidents?: RandomIncidentStatus;
  dailyScenario?: ScenarioDef;
  onClose: () => void;
  onSelectScenario: (scenarioId: string) => void;
  onStartFreeMode: (config: FreeModeConfig) => void;
  onRestartFreeMode?: () => void;
  onStartDailyShift?: () => void;
  onStartEndlessMode?: (config: EndlessConfig) => void;
  onRestartEndless?: () => void;
  onUpdateRandomIncidents?: (config: RandomIncidentConfig) => void;
  onTriggerRandomIncidentNow?: () => void;
  onOpenCareer?: () => void;
  onResetCareer?: () => void;
  onTriggerIncident: (input: ManualIncidentInput) => void;
  onApplyWeather: (condition: WeatherCondition, windSpeedMs: number) => void;
}

const CAUSAL_TONE_COLOR = {
  INFO: '#38BDF8',
  GOOD: '#34D399',
  WARN: '#F59E0B',
  BAD: '#EF4444',
} as const;

const CausalTimelineReportSection: React.FC<{ report: ShiftCausalReport }> = ({ report }) => {
  const { samples, events, turningPoints, nextRunTips } = report;
  const W = 640;
  const H = 132;
  const padL = 32;
  const padR = 16;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const minSec = samples.length > 0 ? samples[0].simTimeSec : 0;
  const maxSec =
    samples.length > 1
      ? Math.max(minSec + 60, samples[samples.length - 1].simTimeSec)
      : minSec + 60;
  const span = Math.max(1, maxSec - minSec);
  const toX = (sec: number) => padL + ((sec - minSec) / span) * plotW;
  const toY = (pct: number) => padT + (1 - Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const linePath = (getter: (s: ShiftCausalReport['samples'][number]) => number) => {
    if (samples.length === 0) return '';
    if (samples.length === 1) {
      const y = toY(getter(samples[0]));
      return `M ${padL} ${y.toFixed(1)} L ${W - padR} ${y.toFixed(1)}`;
    }
    return samples
      .map((s, idx) => `${idx === 0 ? 'M' : 'L'} ${toX(s.simTimeSec).toFixed(1)} ${toY(getter(s)).toFixed(1)}`)
      .join(' ');
  };

  const recentEvents = events.slice(-16).reverse();
  const midSec = minSec + span * 0.5;
  const startLabel = samples[0]?.timestampStr.slice(0, 5) ?? '--:--';
  const endLabel = samples[samples.length - 1]?.timestampStr.slice(0, 5) ?? '--:--';

  return (
    <div className="atos-report-wrap">
      <div className="atos-report-header">
        <span className="atos-section-label" style={{ margin: 0 }}>
          運行推移・因果タイムライン
        </span>
        <div className="atos-report-legend">
          <span><i style={{ backgroundColor: '#34D399' }} />定時率</span>
          <span><i style={{ backgroundColor: '#38BDF8' }} />信頼度</span>
          <span><i style={{ backgroundColor: '#F59E0B' }} />最大混雑</span>
        </div>
      </div>

      <div className="atos-report-chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="atos-report-svg" role="img" aria-label="定時率・信頼度・混雑推移グラフ">
          {/* Grid lines */}
          {[0, 50, 80, 100].map((val) => {
            const y = toY(val);
            const isDanger = val === 80;
            return (
              <g key={val}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke={isDanger ? 'rgba(239, 68, 68, 0.5)' : '#1E293B'}
                  strokeDasharray={isDanger ? '4 3' : undefined}
                  strokeWidth={1}
                />
                <text
                  x={padL - 4}
                  y={y + 3}
                  textAnchor="end"
                  fill={isDanger ? '#FCA5A5' : '#64748B'}
                  fontSize="9"
                  fontFamily="ui-monospace, Consolas, monospace"
                >
                  {val}%
                </text>
              </g>
            );
          })}

          {/* Series paths */}
          <path d={linePath((s) => s.peakActiveCrowdPct)} fill="none" stroke="#F59E0B" strokeWidth="1.6" />
          <path d={linePath((s) => s.trustScore)} fill="none" stroke="#38BDF8" strokeWidth="1.8" />
          <path d={linePath((s) => s.onTimeRatePct)} fill="none" stroke="#34D399" strokeWidth="2.0" />

          {/* Causal event markers */}
          {events.slice(-24).map((ev) => {
            const cx = toX(Math.max(minSec, Math.min(maxSec, ev.simTimeSec)));
            const cy = ev.tone === 'BAD' ? padT + 6 : ev.tone === 'GOOD' ? H - padB - 6 : padT + plotH * 0.5;
            return (
              <circle
                key={ev.id}
                cx={cx}
                cy={cy}
                r={ev.kind === 'FATAL_VIOLATION' ? 4.5 : 3.2}
                fill={CAUSAL_TONE_COLOR[ev.tone]}
                stroke="#0B1016"
                strokeWidth="1"
              >
                <title>{`${ev.timestampStr} ${ev.title} — ${ev.detail}`}</title>
              </circle>
            );
          })}

          {/* Time labels */}
          <text x={padL} y={H - 5} fill="#64748B" fontSize="9" fontFamily="ui-monospace, Consolas, monospace">
            {startLabel}
          </text>
          <text x={toX(midSec)} y={H - 5} textAnchor="middle" fill="#64748B" fontSize="9" fontFamily="ui-monospace, Consolas, monospace">
            {formatClockHHMM(midSec)}
          </text>
          <text x={W - padR} y={H - 5} textAnchor="end" fill="#64748B" fontSize="9" fontFamily="ui-monospace, Consolas, monospace">
            {endLabel}
          </text>
        </svg>
      </div>

      {/* Diagnosis 2-column box */}
      <div className="atos-report-diagnosis">
        <div className="atos-report-diag-box">
          <div className="atos-report-diag-title">ターニングポイント</div>
          <ul>
            {turningPoints.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        </div>
        <div className="atos-report-diag-box is-tips">
          <div className="atos-report-diag-title">次回ランクアップ提案</div>
          <ul>
            {nextRunTips.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Causal Event Timeline */}
      <div className="atos-report-events">
        <div className="atos-section-label" style={{ marginBottom: 4 }}>
          主要イベントログ ({events.length}件)
        </div>
        {recentEvents.length === 0 ? (
          <div style={{ fontSize: 10.5, color: 'var(--atos-text-muted)', padding: '6px 0' }}>
            まだ主要イベントは記録されていません。
          </div>
        ) : (
          <div className="atos-report-event-list">
            {recentEvents.map((ev) => (
              <div key={ev.id} className={`atos-report-event-item tone-${ev.tone}`}>
                <span className="atos-report-event-time tabular">{ev.timestampStr}</span>
                <span
                  className="atos-report-event-dot"
                  style={{ backgroundColor: CAUSAL_TONE_COLOR[ev.tone] }}
                  aria-hidden="true"
                />
                <span className="atos-report-event-body">
                  <strong>{ev.title}</strong>
                  <span>{ev.detail}</span>
                </span>
                {ev.impactTag && <span className="atos-report-event-tag">{ev.impactTag}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const TSR_DISABLED_INCIDENT_TYPES = new Set<IncidentType>([
  'HUMAN_ACCIDENT',
  'OVERHEAD_WIRE',
  'VEHICLE_FAULT',
  'MEDICAL_EMERGENCY',
]);

function gradeClassName(grade: ScenarioGrade): string {
  return grade === 'S+' ? 'grade-S-plus' : `grade-${grade}`;
}

const PERIOD_OPTIONS: Array<{ value: TimePeriod; label: string }> = [
  { value: 'MORNING_RUSH', label: '朝ラッシュ (08:00)' },
  { value: 'DAYTIME', label: '日中 (12:00)' },
  { value: 'EVENING_RUSH', label: '夕ラッシュ (17:30)' },
  { value: 'LATE_NIGHT', label: '深夜 (23:30)' },
];

const WEATHER_OPTIONS: Array<{ value: WeatherCondition; label: string; defaultWind: number }> = [
  { value: 'CLEAR', label: '晴', defaultWind: 4 },
  { value: 'CLOUDY', label: '曇', defaultWind: 6 },
  { value: 'RAIN', label: '雨', defaultWind: 9 },
  { value: 'HEAVY_RAIN', label: '豪雨', defaultWind: 14 },
  { value: 'HIGH_WIND', label: '強風', defaultWind: 22 },
  { value: 'STORM', label: '嵐', defaultWind: 28 },
];

const LIGHTING_OPTIONS: Array<{ value: LightingOverride; label: string }> = [
  { value: 'AUTO', label: '自動' },
  { value: 'DAY', label: '昼固定' },
  { value: 'NIGHT', label: '夜固定' },
];

const TSR_OPTIONS: Array<{ value: number | null; label: string }> = [
  { value: null, label: 'なし' },
  { value: 25, label: '25 km/h' },
  { value: 45, label: '45 km/h' },
  { value: 55, label: '55 km/h' },
  { value: 60, label: '60 km/h' },
];

export const IncidentControlModal: React.FC<IncidentControlModalProps> = ({
  mode,
  currentScenarioId,
  scenarioResult,
  currentWeather,
  bestRecords,
  doorReopenCount,
  liveShiftReport = null,
  liveKpi,
  currentScenarioTitle = null,
  careerProfile,
  lastCareerOutcome = null,
  randomIncidents,
  dailyScenario,
  onClose,
  onSelectScenario,
  onStartFreeMode,
  onRestartFreeMode,
  onStartDailyShift,
  onStartEndlessMode,
  onRestartEndless,
  onUpdateRandomIncidents,
  onTriggerRandomIncidentNow,
  onOpenCareer,
  onResetCareer,
  onTriggerIncident,
  onApplyWeather,
}) => {
  // Scenario modal tab
  const [selectTab, setSelectTab] = useState<'SCENARIOS' | 'DAILY_ENDLESS' | 'FREE'>('SCENARIOS');

  // Custom Free Mode config
  const [freePeriod, setFreePeriod] = useState<TimePeriod>('MORNING_RUSH');
  const [freeWeather, setFreeWeather] = useState<WeatherCondition>('CLEAR');
  const [freeWind, setFreeWind] = useState(4);
  const [freeLighting, setFreeLighting] = useState<LightingOverride>('AUTO');
  const [freeRandomFreq, setFreeRandomFreq] = useState<RandomIncidentFrequency>('OFF');
  const [freeRandomImpact, setFreeRandomImpact] = useState<RandomIncidentImpact>('MIXED');
  const [freeRandomLine, setFreeRandomLine] = useState<'ALL' | LineId>('ALL');

  // Endless Mode config
  const [endlessPeriod, setEndlessPeriod] = useState<TimePeriod>('MORNING_RUSH');
  const [endlessWeather, setEndlessWeather] = useState<WeatherCondition>('CLEAR');
  const [endlessWind, setEndlessWind] = useState(4);
  const [endlessRandomFreq, setEndlessRandomFreq] = useState<RandomIncidentFrequency>('MEDIUM');
  const [endlessRandomImpact, setEndlessRandomImpact] = useState<RandomIncidentImpact>('MIXED');
  const [endlessRandomLine, setEndlessRandomLine] = useState<'ALL' | LineId>('ALL');

  // Career reset 2-step confirmation
  const [confirmResetCareer, setConfirmResetCareer] = useState(false);

  // Manual Incident injector state
  const [incType, setIncType] = useState<IncidentType>('MEDICAL_EMERGENCY');
  const [incLineId, setIncLineId] = useState<LineId>('JY');
  const [incStationId, setIncStationId] = useState<string>('shinjuku');
  const [incToStationId, setIncToStationId] = useState<string>('');
  const [incDurationMin, setIncDurationMin] = useState<number>(6);
  const [incTsrKmh, setIncTsrKmh] = useState<number | null>(null);

  // Weather injector state
  const [weatherCond, setWeatherCond] = useState<WeatherCondition>(currentWeather.condition);
  const [windMs, setWindMs] = useState<number>(Math.round(currentWeather.windSpeedMs));
  const prevModeRef = useRef<IncidentModalMode | null>(null);

  useEffect(() => {
    if (mode === 'MANUAL_INCIDENT' && prevModeRef.current !== 'MANUAL_INCIDENT') {
      setWeatherCond(currentWeather.condition);
      setWindMs(Math.round(currentWeather.windSpeedMs));
    }
    if (mode !== 'CAREER') {
      setConfirmResetCareer(false);
    }
    prevModeRef.current = mode;
  }, [mode, currentWeather.condition, currentWeather.windSpeedMs]);

  const isTsrDisabled = TSR_DISABLED_INCIDENT_TYPES.has(incType);

  const lineStations = useMemo(() => {
    const stations = LINES[incLineId].stations;
    if (incType === 'MEDICAL_EMERGENCY') {
      return stations.filter((sid) => !STATIONS[sid]?.isJunction);
    }
    return stations;
  }, [incLineId, incType]);

  useEffect(() => {
    if (!lineStations.includes(incStationId)) {
      setIncStationId(lineStations[0] ?? 'tokyo');
      setIncToStationId('');
    }
  }, [lineStations, incStationId]);

  const adjacentStations = useMemo(() => {
    const line = LINES[incLineId];
    const idx = line.stations.indexOf(incStationId);
    if (idx === -1) return [];
    const n = line.stations.length;
    const adj: string[] = [];
    if (line.isLoop) {
      adj.push(line.stations[(idx - 1 + n) % n]);
      adj.push(line.stations[(idx + 1) % n]);
    } else {
      if (idx > 0) adj.push(line.stations[idx - 1]);
      if (idx < n - 1) adj.push(line.stations[idx + 1]);
    }
    return adj;
  }, [incLineId, incStationId]);

  useEffect(() => {
    if (incToStationId && !adjacentStations.includes(incToStationId)) {
      setIncToStationId('');
    }
  }, [adjacentStations, incToStationId]);

  if (!mode) return null;
  if (mode === 'SCENARIO_RESULT' && !scenarioResult) return null;
  if (mode === 'SHIFT_REPORT' && !liveShiftReport) return null;
  if (mode === 'CAREER' && !careerProfile) return null;

  const handleTemplateSelect = (type: IncidentType) => {
    setIncType(type);
    const tpl = MANUAL_INCIDENT_TEMPLATES.find((t) => t.type === type);
    if (tpl) {
      setIncDurationMin(Math.max(1, Math.min(120, Math.round(tpl.defaultDurationSec / 60))));
      setIncTsrKmh(TSR_DISABLED_INCIDENT_TYPES.has(type) ? null : tpl.defaultTsrKmh);
    }
    if (type === 'MEDICAL_EMERGENCY' && STATIONS[incStationId]?.isJunction) {
      const firstValid = LINES[incLineId].stations.find((sid) => !STATIONS[sid]?.isJunction);
      setIncStationId(firstValid ?? 'tokyo');
      setIncToStationId('');
    }
  };

  const handleLineChange = (nextLineId: LineId) => {
    setIncLineId(nextLineId);
    const candidates =
      incType === 'MEDICAL_EMERGENCY'
        ? LINES[nextLineId].stations.filter((sid) => !STATIONS[sid]?.isJunction)
        : LINES[nextLineId].stations;
    setIncStationId(candidates[0] ?? 'tokyo');
    setIncToStationId('');
  };

  const nextScenario = (() => {
    const idx = SCENARIOS.findIndex((s) => s.id === (scenarioResult?.scenarioId ?? currentScenarioId));
    if (idx >= 0 && idx + 1 < SCENARIOS.length) return SCENARIOS[idx + 1];
    return null;
  })();

  const resultScenario = scenarioResult
    ? SCENARIOS.find((s) => s.id === scenarioResult.scenarioId) ?? null
    : null;

  const activeRandomCfg: RandomIncidentConfig =
    randomIncidents?.config ?? DEFAULT_RANDOM_INCIDENT_CONFIG;
  const careerProgress = careerProfile ? getCareerRankProgress(careerProfile.xp) : null;
  const dailyTodayBest =
    dailyScenario?.dailyDateKey && careerProfile
      ? careerProfile.dailyBests[dailyScenario.dailyDateKey]
      : undefined;

  const formatMmSs = (sec: number): string => {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  return (
    <div
      className="atos-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={
        mode === 'SCENARIO_SELECT'
          ? 'シナリオ・デイリー・エンドレス・フリーモード選択'
          : mode === 'MANUAL_INCIDENT'
            ? '輸送障害・ランダム発生・気象コントロール'
            : mode === 'SHIFT_REPORT'
              ? '運行推移・因果レポート'
              : mode === 'CAREER'
                ? '指令キャリア・表彰メダル'
                : 'シナリオ評価レポート'
      }
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`atos-modal${
          mode === 'SCENARIO_RESULT' || mode === 'SHIFT_REPORT' || mode === 'CAREER'
            ? ' atos-modal--report'
            : ''
        }`}
      >
        <div className="atos-modal-header">
          <div className="atos-modal-title">
            {mode === 'SCENARIO_SELECT' && '業務モード選択（シナリオ / デイリー / エンドレス / フリー）'}
            {mode === 'MANUAL_INCIDENT' && '輸送障害コントロール（自動ランダム / 手動投入 / 気象）'}
            {mode === 'SCENARIO_RESULT' &&
              (scenarioResult?.shiftKind === 'ENDLESS'
                ? 'エンドレス勤務交代レポート'
                : scenarioResult?.shiftKind === 'DAILY'
                  ? 'デイリーシフト評価レポート'
                  : 'シナリオ運行評価レポート')}
            {mode === 'SHIFT_REPORT' && `運行推移・因果レポート${currentScenarioTitle ? ` — ${currentScenarioTitle}` : ''}`}
            {mode === 'CAREER' && '総合指令キャリア・昇格進捗・表彰メダル'}
          </div>
          <button type="button" className="atos-btn atos-btn--xs" onClick={onClose}>
            閉じる (Esc)
          </button>
        </div>

        {/* SCENARIO SELECT */}
        {mode === 'SCENARIO_SELECT' && (
          <div className="atos-modal-body">
            {careerProfile && careerProgress && (
              <div className="atos-career-bar">
                <span
                  className="atos-career-pill"
                  style={{ borderColor: careerProgress.currentRank.badgeColor, color: careerProgress.currentRank.badgeColor }}
                >
                  {careerProgress.currentRank.titleJa}
                </span>
                <div style={{ flex: '1 1 auto', minWidth: 120 }}>
                  <div className="atos-xp-track" style={{ height: 5 }}>
                    <div
                      className="atos-xp-fill"
                      style={{
                        width: `${careerProgress.progressPct}%`,
                        backgroundColor: careerProgress.currentRank.badgeColor,
                      }}
                    />
                  </div>
                </div>
                <span className="tabular" style={{ fontSize: 10, color: '#CBD5E1', whiteSpace: 'nowrap' }}>
                  {careerProfile.xp.toLocaleString('ja-JP')} XP · メダル {careerProfile.unlockedMedalIds.length}/{CAREER_MEDALS.length}
                </span>
                {onOpenCareer && (
                  <button type="button" className="atos-btn atos-btn--xs" onClick={onOpenCareer}>
                    キャリア詳細
                  </button>
                )}
              </div>
            )}

            <div className="atos-mode-tabs" role="tablist" aria-label="業務モード切替">
              <button
                type="button"
                role="tab"
                aria-selected={selectTab === 'SCENARIOS'}
                className={`atos-mode-tab${selectTab === 'SCENARIOS' ? ' is-active' : ''}`}
                onClick={() => setSelectTab('SCENARIOS')}
              >
                実戦シナリオ ({SCENARIOS.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={selectTab === 'DAILY_ENDLESS'}
                className={`atos-mode-tab${selectTab === 'DAILY_ENDLESS' ? ' is-active' : ''}`}
                onClick={() => setSelectTab('DAILY_ENDLESS')}
              >
                デイリー / エンドレス
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={selectTab === 'FREE'}
                className={`atos-mode-tab${selectTab === 'FREE' ? ' is-active' : ''}`}
                onClick={() => setSelectTab('FREE')}
              >
                フリーモード
              </button>
            </div>

            {selectTab === 'SCENARIOS' && (
              <div>
                <div className="atos-section-label" style={{ marginBottom: 8 }}>
                  承認済み障害シナリオ（全5件・階級ロックなし）
                </div>
                <div className="atos-scenario-grid">
                  {SCENARIOS.map((sc) => {
                    const isCurrent = sc.id === currentScenarioId;
                    const bestRec = bestRecords?.[sc.id];
                    const recRankId = SCENARIO_RECOMMENDED_RANKS[sc.id];
                    const recRank = recRankId ? getRankById(recRankId) : null;
                    const diffTone =
                      sc.difficulty === '特級'
                        ? { color: 'var(--atos-danger-soft)', borderColor: 'var(--atos-danger-border)', backgroundColor: 'var(--atos-danger-bg)' }
                        : sc.difficulty === '上級'
                          ? { color: 'var(--atos-warn-soft)', borderColor: 'var(--atos-warn-border)', backgroundColor: 'var(--atos-warn-bg)' }
                          : {};

                    return (
                      <div
                        key={sc.id}
                        className={`atos-scenario-card${isCurrent ? ' is-current' : ''}`}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                              <span className="atos-scenario-diff" style={diffTone}>
                                {sc.difficulty}
                              </span>
                              <span className="tabular" style={{ fontSize: 10, color: 'var(--atos-text-muted)' }}>
                                {sc.code}
                              </span>
                            </span>
                            <span className="tabular" style={{ fontSize: 10, color: 'var(--atos-text-secondary)' }}>
                              {formatClockHHMM(sc.startTimeSec)}–{formatClockHHMM(sc.startTimeSec + sc.durationSec)}
                            </span>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                            <div style={{ fontSize: 12.5, fontWeight: 800, color: 'var(--atos-text-primary)' }}>
                              {sc.title}
                            </div>
                            {recRank && (
                              <span className="atos-rec-rank-tag" style={{ color: recRank.badgeColor, borderColor: `${recRank.badgeColor}66` }}>
                                推奨:{recRank.shortLabel}
                              </span>
                            )}
                          </div>

                          {bestRec && (
                            <div className="atos-record-chip tabular" title={`自己ベスト記録（信頼評価 ${bestRec.bestReliability}点）`}>
                              <span className={`atos-record-grade ${gradeClassName(bestRec.bestGrade)}`}>
                                {bestRec.bestGrade}
                              </span>
                              <span className="atos-record-score">
                                最高 {bestRec.bestScorePoints.toLocaleString('ja-JP')}pt
                              </span>
                            </div>
                          )}

                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                            {sc.focusLineIds.map((lid) => (
                              <span
                                key={lid}
                                className="atos-line-code"
                                style={{
                                  backgroundColor: LINES[lid].color,
                                  color: lid === 'JB' || lid === 'JY' ? '#0B1016' : '#F8FAFC',
                                }}
                              >
                                {lid}
                              </span>
                            ))}
                          </div>

                          <div style={{ fontSize: 10.5, color: 'var(--atos-text-secondary)', lineHeight: 1.45 }}>
                            {sc.description}
                          </div>

                          <ul className="atos-scenario-obj">
                            {sc.objectives.map((obj) => (
                              <li key={obj}>{obj}</li>
                            ))}
                          </ul>
                        </div>

                        <button
                          type="button"
                          className={`atos-btn atos-btn--sm ${isCurrent ? 'atos-btn--ok' : 'atos-btn--active'}`}
                          onClick={() => onSelectScenario(sc.id)}
                        >
                          {isCurrent ? 'このシナリオを最初から再開' : 'このシナリオを開始'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {selectTab === 'DAILY_ENDLESS' && (
              <div className="atos-daily-endless-grid">
                {/* Daily Shift Card */}
                <div className="atos-scenario-card is-daily">
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span className="atos-scenario-diff is-daily">デイリー</span>
                      <span className="tabular" style={{ fontSize: 10, color: '#94A3B8' }}>
                        {dailyScenario?.dailyDateKey ?? '--'} · {dailyScenario?.code ?? 'DY'}
                      </span>
                    </div>
                    <div style={{ fontSize: 14, fontWeight: 900, color: '#F8FAFC' }}>
                      {dailyScenario?.title ?? '今日のデイリーシフト'}
                    </div>
                    <div style={{ fontSize: 11, color: '#BAE6FD', fontWeight: 700 }}>
                      {dailyScenario?.dailyModifierLabel ?? '日替わり共通条件'}（25分間）
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--atos-text-secondary)', lineHeight: 1.45 }}>
                      {dailyScenario?.description ?? '毎日同じ日付シードで生成されるチャレンジです。'}
                    </div>
                    {dailyScenario && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                        {dailyScenario.focusLineIds.map((lid) => (
                          <span
                            key={lid}
                            className="atos-line-code"
                            style={{
                              backgroundColor: LINES[lid].color,
                              color: lid === 'JB' || lid === 'JY' ? '#0B1016' : '#F8FAFC',
                            }}
                          >
                            {lid}
                          </span>
                        ))}
                      </div>
                    )}
                    {dailyTodayBest ? (
                      <div className="atos-record-chip tabular">
                        <span className={`atos-record-grade ${gradeClassName(dailyTodayBest.bestGrade)}`}>
                          {dailyTodayBest.bestGrade}
                        </span>
                        <span className="atos-record-score">
                          本日達成済（最高 {dailyTodayBest.bestScorePoints.toLocaleString('ja-JP')}pt）
                        </span>
                      </div>
                    ) : (
                      <div className="atos-career-medal-chip" style={{ alignSelf: 'flex-start' }}>
                        初回クリアボーナス +150 XP
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="atos-btn atos-btn--sm atos-btn--active"
                    onClick={() => onStartDailyShift?.()}
                  >
                    {dailyTodayBest ? '今日のデイリーを再挑戦' : '今日のデイリーを開始'}
                  </button>
                </div>

                {/* Endless Shift Card */}
                <div className="atos-scenario-card is-endless">
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span className="atos-scenario-diff is-endless">エンドレス</span>
                      <span className="tabular" style={{ fontSize: 10, color: '#FDE68A' }}>
                        自己最長 {formatMmSs(careerProfile?.endlessBestSec ?? 0)} / Lv.{careerProfile?.endlessBestThreatLevel ?? 1}
                      </span>
                    </div>
                    <div style={{ fontSize: 14, fontWeight: 900, color: '#F8FAFC' }}>
                      耐久運行管理（エンドレスシフト）
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--atos-text-secondary)', lineHeight: 1.45 }}>
                      7分ごとに負荷レベルが Lv.1→Lv.5 へ上昇し、突発障害の頻度と重度が増します。「勤務交代」でいつでも評価確定・XP獲得可能です（信頼度0で失敗）。
                    </div>

                    <div className="atos-form-grid">
                      <label className="atos-form-field">
                        <span>時間帯</span>
                        <select
                          className="atos-select"
                          value={endlessPeriod}
                          onChange={(e) => setEndlessPeriod(e.target.value as TimePeriod)}
                        >
                          {PERIOD_OPTIONS.map((p) => (
                            <option key={p.value} value={p.value}>{p.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="atos-form-field">
                        <span>天候</span>
                        <select
                          className="atos-select"
                          value={endlessWeather}
                          onChange={(e) => {
                            const val = e.target.value as WeatherCondition;
                            setEndlessWeather(val);
                            const found = WEATHER_OPTIONS.find((w) => w.value === val);
                            if (found) setEndlessWind(found.defaultWind);
                          }}
                        >
                          {WEATHER_OPTIONS.map((w) => (
                            <option key={w.value} value={w.value}>{w.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="atos-form-field">
                        <span>ランダム障害 頻度</span>
                        <select
                          className="atos-select"
                          value={endlessRandomFreq}
                          onChange={(e) => setEndlessRandomFreq(e.target.value as RandomIncidentFrequency)}
                        >
                          {RANDOM_FREQUENCY_ORDER.filter((id) => id !== 'OFF').map((fid) => (
                            <option key={fid} value={fid}>{RANDOM_FREQUENCY_META[fid].label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="atos-form-field">
                        <span>影響度合い</span>
                        <select
                          className="atos-select"
                          value={endlessRandomImpact}
                          onChange={(e) => setEndlessRandomImpact(e.target.value as RandomIncidentImpact)}
                        >
                          {RANDOM_IMPACT_ORDER.map((iid) => (
                            <option key={iid} value={iid}>{RANDOM_IMPACT_META[iid].label}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <label className="atos-form-field">
                      <span>ランダム障害 対象路線</span>
                      <select
                        className="atos-select"
                        value={endlessRandomLine}
                        onChange={(e) => setEndlessRandomLine(e.target.value as 'ALL' | LineId)}
                      >
                        <option value="ALL">全11路線</option>
                        {LINE_ORDER.map((lid) => (
                          <option key={lid} value={lid}>{lid} {LINES[lid].nameJa}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <button
                    type="button"
                    className="atos-btn atos-btn--sm atos-btn--warn"
                    onClick={() =>
                      onStartEndlessMode?.({
                        period: endlessPeriod,
                        weather: endlessWeather,
                        windSpeedMs: endlessWind,
                        lightingOverride: 'AUTO',
                        randomIncidents: {
                          frequency: endlessRandomFreq,
                          impact: endlessRandomImpact,
                          lineScope: endlessRandomLine,
                        },
                      })
                    }
                  >
                    エンドレスを開始
                  </button>
                </div>
              </div>
            )}

            {selectTab === 'FREE' && (
              <div className="atos-console-section">
                <div className="atos-section-label">フリーモード（時間制限なし・障害手動＆ランダム発生対応）</div>
                <div className="atos-free-grid">
                  {FREE_MODE_PRESETS.map((preset) => (
                    <div
                      key={preset.id}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                        gap: 6,
                        padding: 9,
                        backgroundColor: 'var(--atos-bg-deep)',
                        border: '1px solid var(--atos-border)',
                        borderRadius: 4,
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 11.5, fontWeight: 700, marginBottom: 3 }}>
                          {preset.label}
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--atos-text-secondary)', lineHeight: 1.4 }}>
                          {preset.description}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="atos-btn atos-btn--xs"
                        onClick={() =>
                          onStartFreeMode({
                            ...preset.config,
                            ...(freeRandomFreq !== 'OFF'
                              ? {
                                  randomIncidents: {
                                    frequency: freeRandomFreq,
                                    impact: freeRandomImpact,
                                    lineScope: freeRandomLine,
                                  },
                                }
                              : {}),
                          })
                        }
                      >
                        プリセット起動
                      </button>
                    </div>
                  ))}
                </div>

                <div
                  style={{
                    marginTop: 6,
                    paddingTop: 10,
                    borderTop: '1px solid var(--atos-border-subtle)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'flex-end',
                    gap: 8,
                  }}
                >
                  <label className="atos-form-field">
                    <span>時間帯</span>
                    <select
                      className="atos-select"
                      value={freePeriod}
                      onChange={(e) => setFreePeriod(e.target.value as TimePeriod)}
                    >
                      {PERIOD_OPTIONS.map((p) => (
                        <option key={p.value} value={p.value}>{p.label}</option>
                      ))}
                    </select>
                  </label>

                  <label className="atos-form-field">
                    <span>天候</span>
                    <select
                      className="atos-select"
                      value={freeWeather}
                      onChange={(e) => {
                        const val = e.target.value as WeatherCondition;
                        setFreeWeather(val);
                        const found = WEATHER_OPTIONS.find((w) => w.value === val);
                        if (found) setFreeWind(found.defaultWind);
                      }}
                    >
                      {WEATHER_OPTIONS.map((w) => (
                        <option key={w.value} value={w.value}>{w.label}</option>
                      ))}
                    </select>
                  </label>

                  <label className="atos-form-field" style={{ minWidth: 120 }}>
                    <span>風速: <strong className="tabular">{freeWind} m/s</strong></span>
                    <input
                      type="range"
                      className="atos-sound-slider"
                      min={0}
                      max={35}
                      value={freeWind}
                      onChange={(e) => setFreeWind(Number(e.target.value))}
                    />
                  </label>

                  <label className="atos-form-field">
                    <span>照明</span>
                    <select
                      className="atos-select"
                      value={freeLighting}
                      onChange={(e) => setFreeLighting(e.target.value as LightingOverride)}
                    >
                      {LIGHTING_OPTIONS.map((l) => (
                        <option key={l.value} value={l.value}>{l.label}</option>
                      ))}
                    </select>
                  </label>

                  <label className="atos-form-field">
                    <span>ランダム頻度</span>
                    <select
                      className="atos-select"
                      value={freeRandomFreq}
                      onChange={(e) => setFreeRandomFreq(e.target.value as RandomIncidentFrequency)}
                    >
                      {RANDOM_FREQUENCY_ORDER.map((fid) => (
                        <option key={fid} value={fid}>{RANDOM_FREQUENCY_META[fid].label}</option>
                      ))}
                    </select>
                  </label>

                  <label className="atos-form-field">
                    <span>影響度合い</span>
                    <select
                      className="atos-select"
                      value={freeRandomImpact}
                      onChange={(e) => setFreeRandomImpact(e.target.value as RandomIncidentImpact)}
                    >
                      {RANDOM_IMPACT_ORDER.map((iid) => (
                        <option key={iid} value={iid}>{RANDOM_IMPACT_META[iid].label}</option>
                      ))}
                    </select>
                  </label>

                  <label className="atos-form-field">
                    <span>対象路線</span>
                    <select
                      className="atos-select"
                      value={freeRandomLine}
                      onChange={(e) => setFreeRandomLine(e.target.value as 'ALL' | LineId)}
                    >
                      <option value="ALL">全11路線</option>
                      {LINE_ORDER.map((lid) => (
                        <option key={lid} value={lid}>{lid} {LINES[lid].nameJa}</option>
                      ))}
                    </select>
                  </label>

                  <button
                    type="button"
                    className="atos-btn atos-btn--sm atos-btn--ok"
                    onClick={() =>
                      onStartFreeMode({
                        period: freePeriod,
                        weather: freeWeather,
                        windSpeedMs: freeWind,
                        lightingOverride: freeLighting,
                        randomIncidents: {
                          frequency: freeRandomFreq,
                          impact: freeRandomImpact,
                          lineScope: freeRandomLine,
                        },
                      })
                    }
                  >
                    カスタム起動
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* MANUAL INCIDENT & WEATHER INJECTOR */}
        {mode === 'MANUAL_INCIDENT' && (
          <div className="atos-modal-body">
            {/* 1. 自動ランダム障害ジェネレータ */}
            <div className="atos-console-section atos-random-panel">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div className="atos-section-label" style={{ margin: 0 }}>
                  1. 自動ランダム障害ジェネレータ（頻度・影響度合い切替）
                </div>
                <span className={`atos-random-status-badge${activeRandomCfg.frequency !== 'OFF' ? ' is-on' : ''}`}>
                  {activeRandomCfg.frequency === 'OFF'
                    ? '自動発生: 停止中'
                    : `稼働中: ${RANDOM_FREQUENCY_META[activeRandomCfg.frequency].shortLabel} / ${RANDOM_IMPACT_META[activeRandomCfg.impact].shortLabel}`}
                </span>
              </div>

              <div className="atos-random-row">
                <span className="atos-random-label">発生頻度</span>
                <div className="atos-seg-group" role="group" aria-label="ランダム障害発生頻度">
                  {RANDOM_FREQUENCY_ORDER.map((fid) => (
                    <button
                      key={fid}
                      type="button"
                      className={`atos-seg-btn ${activeRandomCfg.frequency === fid ? (fid === 'CHAOS' ? 'is-danger-active' : 'is-active') : ''}`}
                      onClick={() =>
                        onUpdateRandomIncidents?.({
                          ...activeRandomCfg,
                          frequency: fid,
                        })
                      }
                      title={RANDOM_FREQUENCY_META[fid].description}
                    >
                      {RANDOM_FREQUENCY_META[fid].shortLabel}
                    </button>
                  ))}
                </div>
              </div>

              <div className="atos-random-row">
                <span className="atos-random-label">影響度合い</span>
                <div className="atos-seg-group" role="group" aria-label="ランダム障害影響度合い">
                  {RANDOM_IMPACT_ORDER.map((iid) => (
                    <button
                      key={iid}
                      type="button"
                      className={`atos-seg-btn ${activeRandomCfg.impact === iid ? (iid === 'SEVERE' ? 'is-danger-active' : 'is-active') : ''}`}
                      onClick={() =>
                        onUpdateRandomIncidents?.({
                          ...activeRandomCfg,
                          impact: iid,
                        })
                      }
                      title={RANDOM_IMPACT_META[iid].description}
                    >
                      {RANDOM_IMPACT_META[iid].shortLabel}
                    </button>
                  ))}
                </div>
              </div>

              <div className="atos-random-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="atos-random-label">対象路線</span>
                  <select
                    className="atos-select"
                    value={activeRandomCfg.lineScope}
                    aria-label="ランダム障害対象路線"
                    onChange={(e) =>
                      onUpdateRandomIncidents?.({
                        ...activeRandomCfg,
                        lineScope: e.target.value as 'ALL' | LineId,
                      })
                    }
                  >
                    <option value="ALL">全11路線（空き路線優先）</option>
                    {LINE_ORDER.map((lid) => (
                      <option key={lid} value={lid}>
                        {lid} {LINES[lid].nameJa}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  className="atos-btn atos-btn--sm atos-btn--warn"
                  onClick={() => onTriggerRandomIncidentNow?.()}
                >
                  今すぐランダム障害を1件発生
                </button>
              </div>

              <div className="atos-random-foot">
                <span>
                  {RANDOM_FREQUENCY_META[activeRandomCfg.frequency].description}
                  {' '}
                  {RANDOM_IMPACT_META[activeRandomCfg.impact].description}
                </span>
                <span className="tabular" style={{ flexShrink: 0, color: '#BAE6FD', fontWeight: 700 }}>
                  {activeRandomCfg.frequency !== 'OFF' && randomIncidents?.nextInSec !== null && randomIncidents?.nextInSec !== undefined
                    ? `次回約 ${formatMmSs(randomIncidents.nextInSec)} / 累計 ${randomIncidents.triggeredCount}件`
                    : `累計 ${randomIncidents?.triggeredCount ?? 0}件`}
                </span>
              </div>
            </div>

            <div className="atos-console-section">
              <div className="atos-section-label">2. 手動ピンポイント投入（全8種テンプレート）</div>
              <div className="atos-inc-type-grid">
                {MANUAL_INCIDENT_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.type}
                    type="button"
                    className={`atos-btn atos-btn--sm ${incType === tpl.type ? 'atos-btn--danger' : 'atos-btn--ghost'}`}
                    onClick={() => handleTemplateSelect(tpl.type)}
                    title={tpl.description}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--atos-text-secondary)' }}>
                {MANUAL_INCIDENT_TEMPLATES.find((t) => t.type === incType)?.description}
              </div>

              <div className="atos-form-grid" style={{ marginTop: 4 }}>
                <label className="atos-form-field">
                  <span>対象路線</span>
                  <select
                    className="atos-select"
                    value={incLineId}
                    onChange={(e) => handleLineChange(e.target.value as LineId)}
                  >
                    {LINE_ORDER.map((lid) => (
                      <option key={lid} value={lid}>
                        {lid} {LINES[lid].nameJa}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="atos-form-field">
                  <span>発生駅・信号場</span>
                  <select
                    className="atos-select"
                    value={incStationId}
                    onChange={(e) => setIncStationId(e.target.value)}
                  >
                    {lineStations.map((sid) => (
                      <option key={sid} value={sid}>
                        {STATIONS[sid]?.nameJa ?? sid}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="atos-form-field">
                  <span>隣接区間（任意）</span>
                  <select
                    className="atos-select"
                    value={incToStationId}
                    disabled={incType === 'MEDICAL_EMERGENCY'}
                    onChange={(e) => setIncToStationId(e.target.value)}
                  >
                    <option value="">指定なし（駅単体）</option>
                    {adjacentStations.map((sid) => (
                      <option key={sid} value={sid}>
                        〜 {STATIONS[sid]?.nameJa ?? sid} 間
                      </option>
                    ))}
                  </select>
                </label>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <label className="atos-form-field">
                    <span>継続時間 (分)</span>
                    <input
                      type="number"
                      className="atos-input tabular"
                      min={1}
                      max={120}
                      value={incDurationMin}
                      onChange={(e) =>
                        setIncDurationMin(
                          Math.max(1, Math.min(120, Math.round(Number(e.target.value) || 1))),
                        )
                      }
                    />
                  </label>
                  <label className="atos-form-field">
                    <span>徐行速度制限</span>
                    <select
                      className="atos-select"
                      disabled={isTsrDisabled}
                      value={isTsrDisabled || incTsrKmh === null ? '' : String(incTsrKmh)}
                      onChange={(e) =>
                        setIncTsrKmh(e.target.value === '' ? null : Number(e.target.value))
                      }
                    >
                      {TSR_OPTIONS.map((opt) => (
                        <option key={opt.label} value={opt.value === null ? '' : String(opt.value)}>
                          {isTsrDisabled && opt.value === null ? '対象外（見合/救護）' : opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                <button
                  type="button"
                  className="atos-btn atos-btn--danger"
                  onClick={() =>
                    onTriggerIncident({
                      type: incType,
                      lineId: incLineId,
                      stationId: incStationId,
                      ...(incType !== 'MEDICAL_EMERGENCY' && incToStationId
                        ? { toStationId: incToStationId }
                        : {}),
                      durationSec: Math.max(1, Math.min(120, incDurationMin)) * 60,
                      tsrSpeedKmh: isTsrDisabled ? null : incTsrKmh,
                    })
                  }
                >
                  障害を投入する
                </button>
              </div>
            </div>

            <div className="atos-console-section">
              <div className="atos-section-label">3. 気象・強風規制コントロール</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {WEATHER_OPTIONS.map((w) => (
                  <button
                    key={w.value}
                    type="button"
                    className={`atos-btn atos-btn--sm ${
                      weatherCond === w.value
                        ? w.value === 'STORM' || w.value === 'HEAVY_RAIN'
                          ? 'atos-btn--danger'
                          : w.value === 'HIGH_WIND' || w.value === 'RAIN'
                            ? 'atos-btn--warn'
                            : 'atos-btn--active'
                        : 'atos-btn--ghost'
                    }`}
                    onClick={() => {
                      setWeatherCond(w.value);
                      setWindMs(w.defaultWind);
                    }}
                  >
                    {w.label}
                  </button>
                ))}
              </div>

              {windMs >= 25 && (
                <div className="atos-fatal-warn-banner" role="alert" style={{ marginTop: 6 }}>
                  ⛔ 風速25m/s以上：橋梁・高架区間の徐行解除や45km/h超への緩和は重大保安事故（一発アウト）となります
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 4 }}>
                <label className="atos-form-field" style={{ flex: '1 1 auto' }}>
                  <span>基準風速: <strong className="tabular">{windMs} m/s</strong>（20m/s以上で橋梁強風徐行、25m/s以上で規制強化）</span>
                  <input
                    type="range"
                    className="atos-sound-slider"
                    min={0}
                    max={35}
                    value={windMs}
                    onChange={(e) => setWindMs(Number(e.target.value))}
                  />
                </label>
                <button
                  type="button"
                  className="atos-btn atos-btn--sm atos-btn--active"
                  onClick={() => onApplyWeather(weatherCond, windMs)}
                >
                  気象を適用
                </button>
              </div>
            </div>
          </div>
        )}

        {/* SCENARIO RESULT */}
        {mode === 'SCENARIO_RESULT' && scenarioResult && (
          <div className="atos-modal-body">
            {scenarioResult.fatalViolation ? (
              <div className="atos-fatal-result-box" role="alert">
                <div className="atos-fatal-result-head">
                  ⛔ 重大保安事故・業務停止（一発アウト）
                </div>
                <div className="atos-fatal-result-title">
                  {scenarioResult.fatalViolation.title}
                </div>
                <div className="atos-fatal-result-detail">
                  {scenarioResult.fatalViolation.detail}
                </div>
              </div>
            ) : (
              scenarioResult.failed && (
                <div className="atos-result-failed-banner">
                  シフト業務失敗（信頼度 0）
                </div>
              )
            )}
            <div
              className={`atos-result-hero${scenarioResult.failed ? ' is-failed' : ''}${
                !scenarioResult.failed && scenarioResult.grade === 'S+' ? ' is-s-plus' : ''
              }`}
            >
              <div
                className={`atos-grade-stamp ${
                  scenarioResult.failed ? 'grade-FAIL' : gradeClassName(scenarioResult.grade)
                }`}
              >
                {scenarioResult.failed ? '!' : scenarioResult.grade}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 13.5, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span>
                    {scenarioResult.fatalViolation
                      ? '重大保安違反により即時業務停止'
                      : scenarioResult.failed
                        ? 'シフト業務失敗 — 信頼度低下により運行終了'
                        : resultScenario?.title ?? 'シナリオ完了'}
                  </span>
                  {!scenarioResult.failed && scenarioResult.grade === 'S+' && (
                    <span className="atos-s-plus-tag">最高評価達成</span>
                  )}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--atos-text-secondary)', lineHeight: 1.5 }}>
                  {scenarioResult.summaryText}
                </div>
              </div>
            </div>

            <div className="atos-result-kpis">
              <div className="atos-result-kpi">
                <span>指令スコア</span>
                <span style={{ color: 'var(--atos-info-soft)' }}>
                  {scenarioResult.scorePoints.toLocaleString('ja-JP')}
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>最大コンボ</span>
                <span style={{ color: scenarioResult.maxCombo >= 2 ? 'var(--atos-warn-soft)' : undefined }}>
                  ×{scenarioResult.maxCombo}
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>要請対応</span>
                <span>
                  {scenarioResult.missionsResolved} / {scenarioResult.missionsTotal}
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>総合評価点</span>
                <span>{scenarioResult.score}</span>
              </div>
              <div className="atos-result-kpi">
                <span>定時運行率</span>
                <span>{scenarioResult.onTimeRatePct.toFixed(1)}%</span>
              </div>
              <div className="atos-result-kpi">
                <span>平均遅延</span>
                <span>{scenarioResult.avgDelayMin.toFixed(1)}分</span>
              </div>
              <div className="atos-result-kpi">
                <span>最大ホーム混雑度</span>
                <span
                  style={{
                    color:
                      scenarioResult.peakCrowdPct >= 80
                        ? 'var(--atos-danger-soft)'
                        : scenarioResult.peakCrowdPct >= 55
                          ? 'var(--atos-warn-soft)'
                          : 'var(--atos-ok-soft)',
                  }}
                >
                  {Math.round(scenarioResult.peakCrowdPct)}%
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>入場規制回数</span>
                <span
                  style={{
                    color:
                      scenarioResult.entryRestrictionCount > 0
                        ? 'var(--atos-danger-soft)'
                        : 'var(--atos-ok-soft)',
                  }}
                >
                  {scenarioResult.entryRestrictionCount}回
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>完了列車</span>
                <span>{scenarioResult.completedTrains}本</span>
              </div>
              <div className="atos-result-kpi">
                <span>運休列車</span>
                <span>{scenarioResult.cancelledTrains}本</span>
              </div>
              <div className="atos-result-kpi">
                <span>保安違反</span>
                <span style={{ color: scenarioResult.safetyViolations > 0 ? 'var(--atos-danger-soft)' : 'var(--atos-ok-soft)' }}>
                  {scenarioResult.safetyViolations}件
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>解決障害</span>
                <span>{scenarioResult.incidentsResolved}件</span>
              </div>
              {(doorReopenCount ?? 0) > 0 && (
                <div className="atos-result-kpi" style={{ gridColumn: '1 / -1', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '5px 10px' }}>
                  <span>混雑によるドア再開閉（車掌対応）</span>
                  <span style={{ fontSize: 12, color: 'var(--atos-warn-soft)' }}>
                    {doorReopenCount}回
                  </span>
                </div>
              )}
              {scenarioResult.causalReport && scenarioResult.causalReport.settlementsTotal > 0 && (
                <div className="atos-result-kpi" style={{ gridColumn: '1 / -1', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '5px 10px' }}>
                  <span>現場効果検証（2段階決着）</span>
                  <span style={{ fontSize: 12, color: 'var(--atos-ok-soft)' }}>
                    {scenarioResult.causalReport.settlementsAchieved} / {scenarioResult.causalReport.settlementsTotal} 達成
                  </span>
                </div>
              )}
              {(scenarioResult.shiftKind === 'ENDLESS' || (scenarioResult.elapsedSec ?? 0) > 0) && (
                <div className="atos-result-kpi" style={{ gridColumn: '1 / -1', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '5px 10px' }}>
                  <span>
                    {scenarioResult.shiftKind === 'ENDLESS'
                      ? `エンドレス継続時間 / 最大負荷`
                      : `勤務経過時間 / ランダム発生`}
                  </span>
                  <span className="tabular" style={{ fontSize: 12, color: 'var(--atos-info-soft)' }}>
                    {formatMmSs(scenarioResult.elapsedSec ?? 0)}
                    {scenarioResult.shiftKind === 'ENDLESS'
                      ? ` · Lv.${scenarioResult.endlessThreatLevel ?? 1}`
                      : ` · ランダム ${scenarioResult.randomIncidentsTriggered ?? 0}件`}
                  </span>
                </div>
              )}
            </div>

            {lastCareerOutcome && (
              <div className={`atos-career-outcome${lastCareerOutcome.promoted ? ' is-promoted' : ''}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ fontWeight: 800, fontSize: 12, color: lastCareerOutcome.promoted ? '#FDE68A' : '#E2E8F0' }}>
                    {lastCareerOutcome.promoted
                      ? `🎉 階級昇格！ ${lastCareerOutcome.previousRank.titleJa} → ${lastCareerOutcome.newRank.titleJa}`
                      : `キャリア査定：+${lastCareerOutcome.xpEarned.toLocaleString('ja-JP')} XP（${lastCareerOutcome.newRank.titleJa}）`}
                  </div>
                  {onOpenCareer && (
                    <button type="button" className="atos-btn atos-btn--xs" onClick={onOpenCareer}>
                      キャリア詳細
                    </button>
                  )}
                </div>
                <div className="atos-career-xp-tags">
                  {lastCareerOutcome.xpBreakdown.map((item, idx) => (
                    <span key={idx} className="atos-career-xp-tag tabular">
                      {item.label} +{item.xp}
                    </span>
                  ))}
                </div>
                {lastCareerOutcome.newlyUnlockedMedals.length > 0 && (
                  <div className="atos-career-xp-tags">
                    {lastCareerOutcome.newlyUnlockedMedals.map((m) => (
                      <span key={m.id} className="atos-career-medal-chip">
                        ★ 新メダル獲得: {m.titleJa}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {scenarioResult.causalReport && (
              <CausalTimelineReportSection report={scenarioResult.causalReport} />
            )}

            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="atos-btn"
                onClick={() => {
                  if (scenarioResult.shiftKind === 'DAILY' && onStartDailyShift) {
                    onStartDailyShift();
                  } else if (scenarioResult.shiftKind === 'ENDLESS' && onRestartEndless) {
                    onRestartEndless();
                  } else if (currentScenarioId && SCENARIOS.some((s) => s.id === scenarioResult.scenarioId)) {
                    onSelectScenario(scenarioResult.scenarioId);
                  } else if (onRestartFreeMode) {
                    onRestartFreeMode();
                  } else {
                    onStartFreeMode(FREE_MODE_PRESETS[0].config);
                  }
                }}
              >
                {scenarioResult.shiftKind === 'DAILY'
                  ? '今日のデイリー再挑戦'
                  : scenarioResult.shiftKind === 'ENDLESS'
                    ? 'エンドレス再挑戦'
                    : currentScenarioId && SCENARIOS.some((s) => s.id === scenarioResult.scenarioId)
                      ? '再挑戦'
                      : 'フリーモード再起動'}
              </button>
              {scenarioResult.shiftKind === 'SCENARIO' && currentScenarioId && nextScenario && (
                <button
                  type="button"
                  className="atos-btn atos-btn--active"
                  onClick={() => onSelectScenario(nextScenario.id)}
                >
                  次のシナリオ ({nextScenario.code})
                </button>
              )}
              <button
                type="button"
                className="atos-btn atos-btn--ok"
                onClick={() => onStartFreeMode(FREE_MODE_PRESETS[0].config)}
              >
                フリーモードへ
              </button>
            </div>
          </div>
        )}

        {/* LIVE SHIFT REPORT */}
        {mode === 'SHIFT_REPORT' && liveShiftReport && (
          <div className="atos-modal-body">
            {liveKpi && (
              <div className="atos-result-kpis">
                <div className="atos-result-kpi">
                  <span>指令スコア</span>
                  <span style={{ color: 'var(--atos-info-soft)' }}>
                    {liveKpi.scorePoints.toLocaleString('ja-JP')}
                  </span>
                </div>
                <div className="atos-result-kpi">
                  <span>定時運行率</span>
                  <span>{liveKpi.onTimeRatePct.toFixed(1)}%</span>
                </div>
                <div className="atos-result-kpi">
                  <span>信頼度</span>
                  <span style={{ color: liveKpi.trustScore < 40 ? 'var(--atos-danger-soft)' : 'var(--atos-ok-soft)' }}>
                    {liveKpi.trustScore}
                  </span>
                </div>
                <div className="atos-result-kpi">
                  <span>現場効果検証</span>
                  <span style={{ color: 'var(--atos-ok-soft)' }}>
                    {liveShiftReport.settlementsAchieved} / {liveShiftReport.settlementsTotal} 達成
                  </span>
                </div>
              </div>
            )}
            <CausalTimelineReportSection report={liveShiftReport} />
          </div>
        )}

        {/* CAREER PROFILE & COMMENDATION MEDALS */}
        {mode === 'CAREER' && careerProfile && careerProgress && (
          <div className="atos-modal-body">
            <div className="atos-career-hero">
              <div
                className="atos-career-emblem"
                style={{
                  borderColor: careerProgress.currentRank.badgeColor,
                  color: careerProgress.currentRank.badgeColor,
                }}
              >
                {careerProgress.currentRank.shortLabel}
              </div>
              <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 15, fontWeight: 900, color: '#F8FAFC' }}>
                      {careerProgress.currentRank.titleJa}
                    </div>
                    <div style={{ fontSize: 10.5, color: 'var(--atos-text-secondary)' }}>
                      {careerProgress.currentRank.description}
                    </div>
                  </div>
                  <div className="tabular" style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 13.5, fontWeight: 800, color: '#38BDF8' }}>
                      {careerProfile.xp.toLocaleString('ja-JP')} XP
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--atos-text-muted)' }}>
                      {careerProgress.nextRank
                        ? `次の階級「${careerProgress.nextRank.titleJa}」まであと ${careerProgress.xpToNext.toLocaleString('ja-JP')} XP`
                        : '最高階級に到達済み'}
                    </div>
                  </div>
                </div>
                <div className="atos-xp-track" aria-label="キャリア昇格進捗">
                  <div
                    className="atos-xp-fill"
                    style={{
                      width: `${careerProgress.progressPct}%`,
                      backgroundColor: careerProgress.currentRank.badgeColor,
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="atos-rank-ladder">
              {CAREER_RANKS.map((r) => {
                const reached = careerProfile.xp >= r.minXp;
                const isCurrent = r.id === careerProgress.currentRank.id;
                return (
                  <div
                    key={r.id}
                    className={`atos-rank-step${reached ? ' is-reached' : ''}${isCurrent ? ' is-current' : ''}`}
                    style={isCurrent ? { borderColor: r.badgeColor } : undefined}
                  >
                    <span className="atos-rank-step-label" style={reached ? { color: r.badgeColor } : undefined}>
                      {r.shortLabel}
                    </span>
                    <span className="atos-rank-step-xp tabular">{r.minXp.toLocaleString('ja-JP')}</span>
                  </div>
                );
              })}
            </div>

            <div className="atos-result-kpis">
              <div className="atos-result-kpi">
                <span>総勤務 / 完走</span>
                <span>{careerProfile.totalShifts} / {careerProfile.totalCompleted}</span>
              </div>
              <div className="atos-result-kpi">
                <span>累計スコア</span>
                <span style={{ color: 'var(--atos-info-soft)' }}>
                  {careerProfile.totalScorePoints.toLocaleString('ja-JP')}
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>累計解消障害</span>
                <span>{careerProfile.totalIncidentsResolved}件</span>
              </div>
              <div className="atos-result-kpi">
                <span>現場効果検証達成</span>
                <span style={{ color: 'var(--atos-ok-soft)' }}>
                  {careerProfile.totalSettlementsAchieved}回
                </span>
              </div>
              <div className="atos-result-kpi">
                <span>エンドレス最長</span>
                <span>{formatMmSs(careerProfile.endlessBestSec)}</span>
              </div>
              <div className="atos-result-kpi">
                <span>獲得表彰メダル</span>
                <span style={{ color: 'var(--atos-warn-soft)' }}>
                  {careerProfile.unlockedMedalIds.length} / {CAREER_MEDALS.length}
                </span>
              </div>
            </div>

            <div className="atos-console-section">
              <div className="atos-section-label">表彰メダル（全{CAREER_MEDALS.length}種）</div>
              <div className="atos-medal-grid">
                {CAREER_MEDALS.map((m) => {
                  const unlocked = careerProfile.unlockedMedalIds.includes(m.id);
                  return (
                    <div
                      key={m.id}
                      className={`atos-medal-card tone-${m.tone}${unlocked ? ' is-unlocked' : ''}`}
                    >
                      <div className="atos-medal-title">
                        <span>{unlocked ? '★' : '☆'}</span>
                        <span>{m.titleJa}</span>
                      </div>
                      <div className="atos-medal-desc">{m.description}</div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="atos-console-section">
              <div className="atos-section-label">直近の勤務履歴（最新{careerProfile.recentHistory.length}件）</div>
              {careerProfile.recentHistory.length === 0 ? (
                <div style={{ fontSize: 10.5, color: 'var(--atos-text-muted)', padding: '6px 0' }}>
                  まだ勤務履歴がありません。シナリオ・デイリー・エンドレスのいずれかを完了すると記録されます。
                </div>
              ) : (
                <div className="atos-report-event-list">
                  {careerProfile.recentHistory.map((h) => (
                    <div key={h.id} className={`atos-report-event-item${h.failed ? ' tone-BAD' : ' tone-GOOD'}`}>
                      <span className="atos-report-event-time tabular">
                        {h.playedAtIso.slice(5, 16).replace('T', ' ')}
                      </span>
                      <span className={`atos-record-grade ${h.failed ? 'grade-FAIL' : gradeClassName(h.grade)}`}>
                        {h.failed ? '!' : h.grade}
                      </span>
                      <span className="atos-report-event-body">
                        <strong>{h.title}</strong>
                        <span>
                          {h.shiftKind} · {h.scorePoints.toLocaleString('ja-JP')}pt
                          {h.shiftKind === 'ENDLESS' ? ` · ${formatMmSs(h.elapsedSec)} (Lv.${h.threatLevel ?? 1})` : ''}
                          {h.randomFrequency ? ` · ランダム:${RANDOM_FREQUENCY_META[h.randomFrequency].shortLabel}` : ''}
                        </span>
                      </span>
                      <span className="atos-report-event-tag tabular">+{h.xpEarned} XP</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {onResetCareer && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {confirmResetCareer ? (
                  <>
                    <button
                      type="button"
                      className="atos-btn atos-btn--xs atos-btn--ghost"
                      onClick={() => setConfirmResetCareer(false)}
                    >
                      キャンセル
                    </button>
                    <button
                      type="button"
                      className="atos-btn atos-btn--xs atos-btn--danger"
                      onClick={() => {
                        onResetCareer();
                        setConfirmResetCareer(false);
                      }}
                    >
                      本当に初期化する
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="atos-btn atos-btn--xs atos-btn--ghost"
                    onClick={() => setConfirmResetCareer(true)}
                  >
                    キャリアデータを初期化
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div className="atos-modal-footer">
          <button type="button" className="atos-btn atos-btn--ghost" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};

export default IncidentControlModal;
