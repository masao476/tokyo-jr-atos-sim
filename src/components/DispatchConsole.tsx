/**
 * TOKYO ATOS-23 — Context-Aware Dispatch Console (src/components/DispatchConsole.tsx)
 *
 * Exposes all 9 core dispatch commands, overtake/cancel, all 5 through-service
 * polarity-exact switches, and all 8 depot extra-train launchers.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { LINE_ORDER, LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import { getValidDirectionsForDepot } from '../sim/dispatch';
import { platformSupportsLineDir } from '../sim/interlocking';
import {
  getSectionFatalBlockers,
  getStationFatalBlockers,
  getTrainFatalBlockers,
  getTsrFatalBlocker,
  isTrainStoppedBySafetyIncident,
  type SafetyEvalContext,
} from '../sim/safety';
import { ATC_NOTCHES, formatSignalIndication } from '../sim/signaling';
import type {
  BlockSection,
  DepotId,
  DepotSnapshotEntry,
  DirectionId,
  DispatchCommand,
  DispatchResult,
  IncidentState,
  JunctionPriorityMode,
  LineId,
  SafetyGuardLevel,
  SelectionState,
  SignalAspect,
  StationLayout,
  ThroughServiceKey,
  TrackNetwork,
  TrainState,
  TrainType,
  WeatherState,
} from '../sim/types';
import SafetyActionButton from './SafetyActionButton';
import TermTip from './TermTip';

export interface DispatchConsoleProps {
  selection: SelectionState;
  trains: TrainState[];
  blocks: Record<string, BlockSection>;
  stationLayouts: Record<string, StationLayout>;
  stationHeld: Record<string, boolean>;
  scopedStationHolds?: Record<string, boolean>;
  throughServices: Record<ThroughServiceKey, boolean>;
  depots: DepotSnapshotEntry[];
  junctionPriority: Record<string, JunctionPriorityMode>;
  lastResult: DispatchResult | null;
  incidents?: IncidentState[];
  weather?: WeatherState;
  network?: TrackNetwork;
  safetyGuardLevel?: SafetyGuardLevel;
  onSafetyBlockedNotice?: (msg: string) => void;
  showAdvancedTabs?: boolean;
  onToggleAdvancedTabs?: () => void;
  onDispatch: (cmd: DispatchCommand) => void;
  onOpenInterlocking: (stationId: string) => void;
}

type ConsoleTab = 'OPS' | 'THROUGH' | 'DEPOT';

const TYPE_LABELS: Record<TrainType, string> = {
  LOCAL: '各駅停車',
  RAPID: '快速',
  SPECIAL_RAPID: '特別快速',
  COMMUTER_RAPID: '通勤快速',
  LIMITED_EXPRESS: '特急',
  OUT_OF_SERVICE: '回送',
};

const STATE_LABELS: Record<TrainState['state'], string> = {
  RUNNING: '走行中',
  STOPPED_STATION: '停車中',
  HELD: '抑止中',
  TURNBACK: '折返中',
  FAULTED: '車両故障',
  FINISHED: '営業終了',
  WAITING_SIGNAL: '信号待ち',
  CANCELLED: '運休',
};

const ASPECT_COLORS: Record<SignalAspect, string> = {
  R: '#EF4444',
  YY: '#F97316',
  Y: '#FACC15',
  YG: '#A3E635',
  G: '#22C55E',
};

const ATS_ASPECT_ORDER: readonly SignalAspect[] = ['G', 'YG', 'Y', 'YY', 'R'];

const DEFAULT_SAFE_WEATHER: WeatherState = {
  condition: 'CLEAR',
  precipitationMmH: 0,
  windSpeedMs: 0,
  rainCells: [],
  windZones: [],
  timeOfDayPhase: 'DAY',
  lightingOverride: 'AUTO',
};

function formatDurationMMSS(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

interface ThroughServiceMeta {
  key: ThroughServiceKey;
  title: string;
  normalIsTrue: boolean;
  onLabel: string;
  offLabel: string;
  onDesc: string;
  offDesc: string;
  actionToTrue: string;
  actionToFalse: string;
}

/**
 * Exact polarity contract matching src/sim/dispatch.ts & engine.ts:
 * - UENO_TOKYO / SOBU_YOKOSUKA / SHONAN_SHINJUKU: true = 直通運転中（通常）
 * - OCHANOMIZU_CROSSOVER: true = 御茶ノ水緊急緩急渡り運用 有効
 * - KEIHIN_RAPID_SUSPEND: true = 京浜東北線 快速中止（全列各駅停車化）
 */
const THROUGH_SERVICES_META: ThroughServiceMeta[] = [
  {
    key: 'UENO_TOKYO',
    title: '上野東京ライン（JT / JJ）',
    normalIsTrue: true,
    onLabel: '直通運転中（通常）',
    offLabel: '上野・東京/品川折返し',
    onDesc: '東海道・宇都宮・高崎・常磐快速線を直通運行しています。',
    offDesc: '直通中止中。南行は上野地平、北行は東京・品川で折返します。',
    actionToTrue: '直通を再開',
    actionToFalse: '直通を中止',
  },
  {
    key: 'SOBU_YOKOSUKA',
    title: '横須賀・総武快速線（JO）',
    normalIsTrue: true,
    onLabel: '直通運転中（通常）',
    offLabel: '東京地下折返し',
    onDesc: '横須賀線〜総武快速線を東京地下経由で直通運行しています。',
    offDesc: '直通中止中。東京駅地下ホームで系統分離・折返します。',
    actionToTrue: '直通を再開',
    actionToFalse: '東京折返しへ分離',
  },
  {
    key: 'SHONAN_SHINJUKU',
    title: '湘南新宿ライン（JS）',
    normalIsTrue: true,
    onLabel: '直通運転中（通常）',
    offLabel: '池袋/大崎打切り・新規抑止',
    onDesc: '大宮〜新宿〜大崎〜蛇窪〜西大井を通常直通運行しています。',
    offDesc: '直通中止中。新規投入を抑止し、池袋・大崎で折返し蛇窪負荷を軽減。',
    actionToTrue: '直通を再開',
    actionToFalse: '直通を中止',
  },
  {
    key: 'OCHANOMIZU_CROSSOVER',
    title: '御茶ノ水 緊急緩急渡り線（JC/JB）',
    normalIsTrue: false,
    onLabel: '御茶ノ水緊急緩急渡り運用 有効',
    offLabel: '通常分離運転',
    onDesc: '中央快速〜総武各駅の緊急渡り進路を有効化。支障時は御茶ノ水折返し。',
    offDesc: '中央快速線と中央・総武線各駅停車を通常どおり分離運行中。',
    actionToTrue: '渡り運用を有効化',
    actionToFalse: '通常分離へ戻す',
  },
  {
    key: 'KEIHIN_RAPID_SUSPEND',
    title: '京浜東北線 快速運転（JK）',
    normalIsTrue: false,
    onLabel: '京浜東北線 快速中止（全列各駅停車化）',
    offLabel: '通常種別',
    onDesc: '通過6駅（西日暮里・日暮里・鶯谷・御徒町・有楽町・新橋）へ臨時停車中。',
    offDesc: '日中快速・各駅停車を通常ダイヤ種別どおり運行中。',
    actionToTrue: '快速を中止（各停化）',
    actionToFalse: '快速運転を再開',
  },
];

function getDirectionText(lineId: LineId, dir: DirectionId): string {
  const line = LINES[lineId];
  const label = line?.directionLabels[dir];
  if (label) return `${dir} (${label})`;
  return dir;
}

export const DispatchConsole: React.FC<DispatchConsoleProps> = ({
  selection,
  trains,
  blocks,
  stationLayouts,
  stationHeld,
  scopedStationHolds,
  throughServices,
  depots,
  junctionPriority,
  lastResult,
  incidents,
  weather,
  network,
  safetyGuardLevel = 'APPRENTICE',
  onSafetyBlockedNotice,
  showAdvancedTabs = false,
  onToggleAdvancedTabs,
  onDispatch,
  onOpenInterlocking,
}) => {
  const [tab, setTab] = useState<ConsoleTab>('OPS');
  const [turnStationId, setTurnStationId] = useState('');
  const [autoTurnbackChecked, setAutoTurnbackChecked] = useState(true);
  const [targetPlatStationId, setTargetPlatStationId] = useState('');
  const [targetPlatformId, setTargetPlatformId] = useState('');
  const [stationScope, setStationScope] = useState('');
  const [sectionDirection, setSectionDirection] = useState<'ALL' | DirectionId>('ALL');
  const [depotSelections, setDepotSelections] = useState<
    Partial<Record<DepotId, { lineId: LineId; direction: DirectionId }>>
  >({});

  // Switch back to OPS tab whenever user selects a new map/list entity
  useEffect(() => {
    if (selection.kind !== 'NONE') {
      setTab('OPS');
    }
  }, [selection]);

  const selectedStationKey = selection.kind === 'STATION' ? selection.stationId : '';
  useEffect(() => {
    setStationScope('');
  }, [selectedStationKey]);

  const selectedSectionKey = selection.kind === 'SECTION' ? selection.sectionKey : '';
  useEffect(() => {
    setSectionDirection('ALL');
  }, [selectedSectionKey]);

  const getBlockerRemainingSec = (
    blocker: { incidentId?: string } | null | undefined,
  ): number | null => {
    if (!blocker?.incidentId || !incidents) return null;
    const inc = incidents.find((i) => i.id === blocker.incidentId && i.active && !i.resolved);
    return inc ? inc.remainingSec : null;
  };

  const safetyCtx = useMemo<SafetyEvalContext>(() => {
    const trainsById: Record<string, TrainState> = {};
    for (const t of trains) {
      trainsById[t.id] = t;
    }
    const evalNetwork: TrackNetwork = network ?? {
      blocks,
      blockOrder: Object.keys(blocks),
      corridorBlocks: {},
      stationLayouts,
      depots: {} as TrackNetwork['depots'],
      junctionPriority,
      sectionKeys: [],
    };
    return {
      network: evalNetwork,
      trainsById,
      incidents: incidents ?? [],
      weather: weather ?? DEFAULT_SAFE_WEATHER,
    };
  }, [network, blocks, stationLayouts, junctionPriority, trains, incidents, weather]);

  const selectedTrain = useMemo(() => {
    if (selection.kind !== 'TRAIN') return null;
    return trains.find((t) => t.id === selection.trainId) ?? null;
  }, [selection, trains]);

  // Turnback station candidates strictly on forward route (never already-departed stations or non-loop origin index 0)
  const turnbackCandidates = useMemo(() => {
    if (!selectedTrain) return [];
    const lineDef = LINES[selectedTrain.lineId];
    const start = selectedTrain.currentStationId
      ? Math.max(0, selectedTrain.routeStationIndex)
      : Math.max(0, selectedTrain.routeStationIndex + 1);
    const seen = new Set<string>();
    const out: Array<{ id: string; name: string }> = [];
    for (let i = start; i < selectedTrain.routeStations.length; i += 1) {
      if (i === 0 && !lineDef?.isLoop) continue;
      const sid = selectedTrain.routeStations[i];
      if (seen.has(sid)) continue;
      seen.add(sid);
      const st = STATIONS[sid];
      if (!st || st.isJunction) continue;
      const layout = stationLayouts[sid];
      const canTurn =
        st.canTurnbackLines.includes(selectedTrain.lineId) ||
        Boolean(
          layout?.platforms.some(
            (p) =>
              p.isTurnback &&
              platformSupportsLineDir(p, selectedTrain.lineId, selectedTrain.direction, 'ENTRY'),
          ),
        );
      if (canTurn) {
        out.push({ id: sid, name: st.nameJa });
      }
    }
    return out;
  }, [selectedTrain, stationLayouts]);

  useEffect(() => {
    if (!selectedTrain) {
      setTurnStationId('');
      return;
    }
    if (turnbackCandidates.some((c) => c.id === turnStationId)) return;
    setTurnStationId(turnbackCandidates[0]?.id ?? '');
  }, [selectedTrain?.id, turnbackCandidates, turnStationId]);

  // Strictly upcoming stations for CHANGE_PLATFORM (never currentStationId or departed stations)
  const aheadStations = useMemo(() => {
    if (!selectedTrain) return [];
    const start = Math.max(0, selectedTrain.routeStationIndex + 1);
    const seen = new Set<string>();
    const out: Array<{ id: string; name: string }> = [];
    for (let i = start; i < selectedTrain.routeStations.length && out.length < 8; i += 1) {
      const sid = selectedTrain.routeStations[i];
      if (sid === selectedTrain.currentStationId || seen.has(sid)) continue;
      seen.add(sid);
      const st = STATIONS[sid];
      if (!st || st.isJunction) continue;
      if (
        stationLayouts[sid]?.platforms.some((p) =>
          platformSupportsLineDir(p, selectedTrain.lineId, selectedTrain.direction, 'ENTRY'),
        )
      ) {
        out.push({ id: sid, name: st.nameJa });
      }
    }
    return out;
  }, [selectedTrain, stationLayouts]);

  useEffect(() => {
    if (!selectedTrain) {
      setTargetPlatStationId('');
      setTargetPlatformId('');
      return;
    }
    const nextValid = aheadStations.some((s) => s.id === targetPlatStationId)
      ? targetPlatStationId
      : selectedTrain.nextStationId && aheadStations.some((s) => s.id === selectedTrain.nextStationId)
        ? selectedTrain.nextStationId
        : aheadStations[0]?.id ?? '';
    setTargetPlatStationId(nextValid);
  }, [selectedTrain?.id, selectedTrain?.nextStationId, aheadStations, targetPlatStationId]);

  const compatiblePlatforms = useMemo(() => {
    if (!selectedTrain || !targetPlatStationId) return [];
    const layout = stationLayouts[targetPlatStationId];
    if (!layout) return [];
    return layout.platforms.filter((p) =>
      platformSupportsLineDir(p, selectedTrain.lineId, selectedTrain.direction, 'ENTRY'),
    );
  }, [selectedTrain, targetPlatStationId, stationLayouts]);

  useEffect(() => {
    if (compatiblePlatforms.some((p) => p.id === targetPlatformId)) return;
    setTargetPlatformId(compatiblePlatforms[0]?.id ?? '');
  }, [compatiblePlatforms, targetPlatformId]);

  // Helper to resolve depot form state with guaranteed valid direction
  const getDepotForm = (depot: DepotSnapshotEntry): { lineId: LineId; direction: DirectionId } => {
    const saved = depotSelections[depot.id];
    const lineId =
      saved && depot.supportedLines.includes(saved.lineId)
        ? saved.lineId
        : depot.supportedLines[0] ?? 'JY';
    const validDirs = getValidDirectionsForDepot(depot.id, depot.stationId, lineId);
    const direction = saved && validDirs.includes(saved.direction) ? saved.direction : validDirs[0];
    return { lineId, direction };
  };

  const updateDepotForm = (
    depot: DepotSnapshotEntry,
    patch: Partial<{ lineId: LineId; direction: DirectionId }>,
  ) => {
    const cur = getDepotForm(depot);
    const nextLine = patch.lineId ?? cur.lineId;
    const validDirs = getValidDirectionsForDepot(depot.id, depot.stationId, nextLine);
    const nextDir =
      patch.direction && validDirs.includes(patch.direction)
        ? patch.direction
        : validDirs.includes(cur.direction)
          ? cur.direction
          : validDirs[0];
    setDepotSelections((prev) => ({
      ...prev,
      [depot.id]: { lineId: nextLine, direction: nextDir },
    }));
  };

  // Section block info
  const sectionInfo = useMemo(() => {
    if (selection.kind !== 'SECTION') return null;
    const segBlocks = Object.values(blocks).filter(
      (b) =>
        b.lineIds.includes(selection.lineId) &&
        ((b.fromStationId === selection.fromStationId && b.toStationId === selection.toStationId) ||
          (b.fromStationId === selection.toStationId && b.toStationId === selection.fromStationId)) &&
        (sectionDirection === 'ALL' || b.direction === sectionDirection),
    );
    const suspended = segBlocks.some((b) => b.suspended);
    const signalFailed = segBlocks.some((b) => b.signalFailed);
    const minTsr = segBlocks.reduce<number | null>((acc, b) => {
      if (b.tsrSpeedKmh === null) return acc;
      return acc === null ? b.tsrSpeedKmh : Math.min(acc, b.tsrSpeedKmh);
    }, null);
    const occCount = segBlocks.reduce((acc, b) => acc + b.occupiedByTrainIds.length, 0);
    return { segBlocks, suspended, signalFailed, minTsr, occCount };
  }, [selection, blocks, sectionDirection]);

  const abnormalThroughCount = THROUGH_SERVICES_META.filter(
    (m) => throughServices[m.key] !== m.normalIsTrue,
  ).length;

  const showThroughTab =
    safetyGuardLevel !== 'APPRENTICE' ||
    showAdvancedTabs ||
    abnormalThroughCount > 0 ||
    tab === 'THROUGH';

  return (
    <section className="atos-console" aria-label="運転整理コンソール">
      <div className="atos-console-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'OPS'}
          className={`atos-dock-tab ${tab === 'OPS' ? 'is-active' : ''}`}
          onClick={() => setTab('OPS')}
        >
          運転整理
        </button>
        {showThroughTab ? (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'THROUGH'}
            className={`atos-dock-tab ${tab === 'THROUGH' ? 'is-active' : ''}`}
            onClick={() => setTab('THROUGH')}
            title="直通切替（系統分離）"
          >
            直通切替
            {abnormalThroughCount > 0 && (
              <span className="atos-badge-dot" style={{ backgroundColor: 'var(--atos-warn)', color: '#0b1016' }}>
                {abnormalThroughCount}
              </span>
            )}
          </button>
        ) : (
          <button
            type="button"
            role="tab"
            aria-selected={false}
            className="atos-dock-tab"
            onClick={() => {
              onToggleAdvancedTabs?.();
              setTab('THROUGH');
            }}
            title="上級タブ（直通切替・系統分離）を表示"
          >
            直通切替 +
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'DEPOT'}
          className={`atos-dock-tab ${tab === 'DEPOT' ? 'is-active' : ''}`}
          onClick={() => setTab('DEPOT')}
          title="臨時出区（基地から増発）"
        >
          臨時出区
        </button>
      </div>

      <div className="atos-console-body">
        {tab === 'OPS' && selection.kind === 'NONE' && (
          <>
            <div className="atos-empty-console">
              <strong style={{ color: 'var(--atos-text-primary)', display: 'block', marginBottom: 4 }}>
                操作対象が未選択です
              </strong>
              運行盤または左の在線一覧から <strong>列車</strong>・<strong>駅</strong>・<strong>駅間線区</strong> を選択してください。
            </div>
            <div className="atos-console-section">
              <div className="atos-section-label">クイック操作</div>
              <div className="atos-btn-grid">
                <button
                  type="button"
                  className="atos-btn atos-btn--sm"
                  onClick={() => setTab('THROUGH')}
                  title="直通切替（系統分離）"
                >
                  広域直通運転切替
                </button>
                <button
                  type="button"
                  className="atos-btn atos-btn--sm"
                  onClick={() => setTab('DEPOT')}
                  title="臨時出区（基地から増発）"
                >
                  車両基地 臨時出区
                </button>
                <button
                  type="button"
                  className="atos-btn atos-btn--sm"
                  onClick={() => onOpenInterlocking('tokyo')}
                >
                  東京 連動盤
                </button>
                <button
                  type="button"
                  className="atos-btn atos-btn--sm"
                  onClick={() => onOpenInterlocking('hebikubo-jn')}
                >
                  蛇窪(信) 連動盤
                </button>
              </div>
            </div>
          </>
        )}

        {/* TRAIN SELECTED */}
        {tab === 'OPS' && selection.kind === 'TRAIN' && selectedTrain && (() => {
          const line = LINES[selectedTrain.lineId];
          const delayMin = Math.floor(selectedTrain.delaySec / 60);
          const curSt = selectedTrain.currentStationId ? STATIONS[selectedTrain.currentStationId] : null;
          const nextSt = selectedTrain.nextStationId ? STATIONS[selectedTrain.nextStationId] : null;
          const ilTargetStation = selectedTrain.currentStationId ?? selectedTrain.nextStationId ?? 'tokyo';
          const isHeld = selectedTrain.state === 'HELD' || selectedTrain.heldByDispatcher;
          const ind = formatSignalIndication(
            selectedTrain.lineId,
            selectedTrain.aspect,
            selectedTrain.atcLimitKmh,
          );
          const strandedSec = selectedTrain.betweenStationStoppedSec ?? 0;

          const trainBlockers = getTrainFatalBlockers(selectedTrain, safetyCtx);
          const safetyStop = isTrainStoppedBySafetyIncident(selectedTrain, safetyCtx);

          return (
            <>
              <div className="atos-console-section">
                <div className="atos-entity-head">
                  <div>
                    <div className="atos-entity-title">
                      <span
                        className="atos-line-code"
                        style={{
                          backgroundColor: line.color,
                          color:
                            selectedTrain.lineId === 'JB' || selectedTrain.lineId === 'JY'
                              ? '#0B1016'
                              : '#F8FAFC',
                        }}
                      >
                        {selectedTrain.lineId}
                      </span>
                      <span className="tabular">{selectedTrain.trainNumber}</span>
                      <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--atos-text-secondary)' }}>
                        {TYPE_LABELS[selectedTrain.trainType]}
                      </span>
                    </div>
                    <div className="atos-entity-sub">
                      {selectedTrain.originName} → {selectedTrain.destinationName}（{selectedTrain.carCount}両）
                      {curSt ? ` · ${curSt.nameJa}停車` : nextSt ? ` · 次駅 ${nextSt.nameJa}` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="atos-btn atos-btn--xs"
                    onClick={() => onOpenInterlocking(ilTargetStation)}
                  >
                    連動盤
                  </button>
                </div>

                <div className="atos-stat-grid">
                  <div className="atos-stat-box">
                    <span>状態</span>
                    <span
                      style={{
                        color:
                          selectedTrain.state === 'FAULTED'
                            ? 'var(--atos-danger-soft)'
                            : isHeld
                              ? 'var(--atos-warn-soft)'
                              : 'var(--atos-ok-soft)',
                      }}
                    >
                      {STATE_LABELS[selectedTrain.state]}
                    </span>
                  </div>
                  <div className="atos-stat-box" title={ind.fullLabel}>
                    <span>{ind.isAtc ? ind.system : 'ATS-P'}</span>
                    {ind.isAtc ? (
                      <span style={{ color: ind.color }}>
                        [{ind.code}] {ind.speedKmh === 0 ? '停' : 'km'}
                      </span>
                    ) : (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <span
                          className="atos-aspect-dot"
                          style={{ backgroundColor: ind.color }}
                        />
                        {ind.code}
                      </span>
                    )}
                  </div>
                  <div className="atos-stat-box">
                    <span>速度</span>
                    <span>{Math.round(selectedTrain.speedKmh)}km/h</span>
                  </div>
                  <div className="atos-stat-box">
                    <span>遅延</span>
                    <span
                      style={{
                        color:
                          delayMin >= 5
                            ? 'var(--atos-danger-soft)'
                            : delayMin >= 1
                              ? 'var(--atos-warn-soft)'
                              : 'var(--atos-ok-soft)',
                      }}
                    >
                      {delayMin > 0 ? `+${delayMin}分` : '定刻'}
                    </span>
                  </div>
                </div>

                {/* D-ATC/CS-ATC Notch Strip OR ATS-P 5-Aspect Lamp Strip */}
                <div className="atos-atc-strip-wrap" aria-label={ind.isAtc ? `${ind.system} 車内信号` : 'ATS-P 地上信号'}>
                  <div className="atos-atc-strip-label">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <TermTip term={ind.isAtc ? ind.system : 'ATS-P'} />
                      <span>{ind.isAtc ? '車内信号' : '地上信号'}</span>
                    </span>
                    <span className="tabular" style={{ color: ind.color, fontWeight: 800 }}>
                      {ind.fullLabel}
                    </span>
                  </div>
                  <div className="atos-atc-strip">
                    {ind.isAtc
                      ? ATC_NOTCHES.map((notch) => {
                          const active = notch === ind.speedKmh;
                          const label = String(notch).padStart(2, '0');
                          return (
                            <span
                              key={notch}
                              className={`atos-atc-notch tabular${active ? ' is-active' : ''}`}
                              style={
                                active
                                  ? {
                                      borderColor: ind.color,
                                      color: ind.color,
                                      backgroundColor: '#0A1118',
                                    }
                                  : undefined
                              }
                            >
                              {label}
                            </span>
                          );
                        })
                      : ATS_ASPECT_ORDER.map((asp) => {
                          const active = asp === selectedTrain.aspect;
                          const aspColor = ASPECT_COLORS[asp];
                          return (
                            <span
                              key={asp}
                              className={`atos-atc-notch${active ? ' is-active' : ''}`}
                              style={
                                active
                                  ? {
                                      borderColor: aspColor,
                                      color: aspColor,
                                      backgroundColor: '#0A1118',
                                    }
                                  : undefined
                              }
                            >
                              <span
                                className="atos-aspect-dot"
                                style={{
                                  width: 6,
                                  height: 6,
                                  backgroundColor: active ? aspColor : '#2B3A4E',
                                }}
                                aria-hidden="true"
                              />
                              {asp}
                            </span>
                          );
                        })}
                  </div>
                </div>

                {strandedSec >= 60 &&
                  (safetyStop.blocked ? (
                    <div
                      className="atos-stranded-banner"
                      role="status"
                      style={{
                        backgroundColor: '#122638',
                        borderColor: '#38BDF8',
                        color: '#BAE6FD',
                      }}
                    >
                      <span className="tabular">
                        🛡 現場安全確認のため停車待機中（再開厳禁） {formatDurationMMSS(strandedSec)}
                      </span>
                      <span className="atos-stranded-sub" style={{ color: '#93C5FD' }}>
                        {safetyStop.reason ?? '安全確認完了まで進行不可（信頼低下なし）'}
                      </span>
                    </div>
                  ) : (
                    <div className="atos-stranded-banner" role="status">
                      <span className="tabular">
                        ⚠ 駅間缶詰警告 {formatDurationMMSS(strandedSec)}
                      </span>
                      <span className="atos-stranded-sub">3分超で車掌無線・信頼低下</span>
                    </div>
                  ))}

                {(selectedTrain.cautionMode25 || selectedTrain.shortTurnStationId || selectedTrain.yieldForOvertake) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 10 }}>
                    {selectedTrain.cautionMode25 && (
                      <span className="atos-scenario-diff" style={{ color: 'var(--atos-warn-soft)', borderColor: 'var(--atos-warn-border)', backgroundColor: 'var(--atos-warn-bg)' }}>
                        25km/h注意運転中
                      </span>
                    )}
                    {selectedTrain.shortTurnStationId && (
                      <span className="atos-scenario-diff">
                        折返予定: {STATIONS[selectedTrain.shortTurnStationId]?.nameJa ?? selectedTrain.shortTurnStationId}
                      </span>
                    )}
                    {selectedTrain.yieldForOvertake && (
                      <span className="atos-scenario-diff">待避設定中</span>
                    )}
                  </div>
                )}

                {trainBlockers.map((b, idx) => (
                  <div key={`${b.code}-${idx}`} className="atos-fatal-warn-banner" role="alert">
                    ⛔ {b.title}（強行再開すると重大保安事故・即業務停止）
                  </div>
                ))}

                <div className="atos-btn-grid">
                  <button
                    type="button"
                    className="atos-btn atos-btn--sm atos-btn--warn"
                    title="抑止（一時停止）"
                    onClick={() => onDispatch({ type: 'HOLD_TRAIN', trainId: selectedTrain.id })}
                  >
                    抑止
                  </button>
                  <SafetyActionButton
                    guardLevel={safetyGuardLevel}
                    fatalBlocker={trainBlockers[0] ?? null}
                    remainingSec={getBlockerRemainingSec(trainBlockers[0])}
                    onBlockedNotice={onSafetyBlockedNotice}
                    dataSafetyRole="console-resume-train"
                    className="atos-btn atos-btn--sm atos-btn--ok"
                    onExecute={() => onDispatch({ type: 'RESUME_TRAIN', trainId: selectedTrain.id })}
                  >
                    運転再開
                  </SafetyActionButton>
                </div>
                <SafetyActionButton
                  guardLevel={safetyGuardLevel}
                  fatalBlocker={trainBlockers[0] ?? null}
                  remainingSec={getBlockerRemainingSec(trainBlockers[0])}
                  onBlockedNotice={onSafetyBlockedNotice}
                  dataSafetyRole="console-resume-train-25"
                  className="atos-btn atos-btn--sm"
                  onExecute={() =>
                    onDispatch({
                      type: 'RESUME_TRAIN',
                      trainId: selectedTrain.id,
                      caution25: true,
                    } as DispatchCommand)
                  }
                >
                  安全確認 25km/h で再開
                </SafetyActionButton>
              </div>

              {/* Short Turn */}
              <div className="atos-console-section">
                <div className="atos-section-label">
                  <TermTip term="打切り折返し" label="途中打切り＆折返し" />
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontWeight: 500, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={autoTurnbackChecked}
                      onChange={(e) => setAutoTurnbackChecked(e.target.checked)}
                    />
                    自動折返
                  </label>
                </div>
                {selectedTrain.state === 'TURNBACK' && selectedTrain.currentStationId && (
                  <button
                    type="button"
                    className="atos-btn atos-btn--sm atos-btn--ok"
                    style={{ marginBottom: 6, width: '100%' }}
                    onClick={() =>
                      onDispatch({
                        type: 'SHORT_TURN',
                        trainId: selectedTrain.id,
                        turnStationId: selectedTrain.currentStationId!,
                        autoTurnback: true,
                      })
                    }
                  >
                    折返実行（{STATIONS[selectedTrain.currentStationId]?.nameJa ?? selectedTrain.currentStationId}）
                  </button>
                )}
                {turnbackCandidates.length === 0 ? (
                  <div style={{ fontSize: 10.5, color: 'var(--atos-text-muted)' }}>
                    前方経路に折返し設備のある駅がありません
                  </div>
                ) : (
                  <div className="atos-field-row">
                    <select
                      className="atos-select"
                      value={turnStationId}
                      onChange={(e) => setTurnStationId(e.target.value)}
                      aria-label="折返し駅選択"
                    >
                      {turnbackCandidates.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} 駅
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="atos-btn atos-btn--sm atos-btn--active"
                      disabled={!turnStationId}
                      onClick={() =>
                        onDispatch({
                          type: 'SHORT_TURN',
                          trainId: selectedTrain.id,
                          turnStationId,
                          autoTurnback: autoTurnbackChecked,
                        })
                      }
                    >
                      打切設定
                    </button>
                  </div>
                )}
              </div>

              {/* Change Platform */}
              <div className="atos-console-section">
                <div className="atos-section-label">着発番線変更</div>
                {aheadStations.length === 0 ? (
                  <div style={{ fontSize: 10.5, color: 'var(--atos-text-muted)' }}>
                    前方駅に番線変更可能なホームがありません
                  </div>
                ) : (
                  <>
                    <div className="atos-field-row">
                      <select
                        className="atos-select"
                        value={targetPlatStationId}
                        onChange={(e) => setTargetPlatStationId(e.target.value)}
                        aria-label="番線変更対象駅"
                      >
                        {aheadStations.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                      <select
                        className="atos-select"
                        value={targetPlatformId}
                        onChange={(e) => setTargetPlatformId(e.target.value)}
                        aria-label="変更先番線"
                      >
                        {compatiblePlatforms.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                            {p.occupiedByTrainId ? ' [在線]' : p.held ? ' [抑止]' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                    <button
                      type="button"
                      className="atos-btn atos-btn--sm"
                      disabled={!targetPlatStationId || !targetPlatformId}
                      onClick={() =>
                        onDispatch({
                          type: 'CHANGE_PLATFORM',
                          trainId: selectedTrain.id,
                          stationId: targetPlatStationId,
                          platformId: targetPlatformId,
                        })
                      }
                    >
                      着発番線を変更
                    </button>
                  </>
                )}
              </div>

              {/* Overtake & Cancel */}
              <div className="atos-console-section">
                <div className="atos-section-label">待避・運休</div>
                <div className="atos-btn-grid">
                  <button
                    type="button"
                    className={`atos-btn atos-btn--sm ${selectedTrain.yieldForOvertake ? 'atos-btn--active' : ''}`}
                    onClick={() =>
                      onDispatch({
                        type: 'SET_OVERTAKE',
                        trainId: selectedTrain.id,
                        enabled: !selectedTrain.yieldForOvertake,
                      })
                    }
                  >
                    {selectedTrain.yieldForOvertake ? '待避解除' : '待避設定'}
                  </button>
                  <button
                    type="button"
                    className="atos-btn atos-btn--sm atos-btn--danger"
                    onClick={() =>
                      onDispatch({
                        type: 'CANCEL_TRAIN',
                        trainId: selectedTrain.id,
                        reason: '運転整理による運休・回送手配',
                      })
                    }
                  >
                    運休・回送
                  </button>
                </div>
              </div>
            </>
          );
        })()}

        {tab === 'OPS' && selection.kind === 'TRAIN' && !selectedTrain && (
          <div className="atos-empty-console">
            選択した列車は営業終了または運休となりました。
          </div>
        )}

        {/* STATION SELECTED */}
        {tab === 'OPS' && selection.kind === 'STATION' && (() => {
          const st = STATIONS[selection.stationId];
          if (!st) return null;
          const isHeld = Boolean(stationHeld[st.id]);
          const numberEntries = Object.entries(st.numbers) as Array<[LineId, string]>;
          const stoppedCount = trains.filter((t) => t.currentStationId === st.id).length;
          const isHebikubo = st.id === 'hebikubo-jn';
          const jnMode = junctionPriority['hebikubo-jn'] ?? 'FIFO';
          const servingLines = LINE_ORDER.filter(
            (lid) =>
              LINES[lid].stations.includes(st.id) ||
              Boolean(st.numbers[lid]) ||
              Boolean(stationLayouts[st.id]?.platforms.some((p) => p.lineIds.includes(lid))),
          );

          let scopedLineId: LineId | undefined;
          let scopedDirection: DirectionId | undefined;
          if (stationScope) {
            const [lidRaw, dirRaw] = stationScope.split(':');
            if (lidRaw && lidRaw in LINES) {
              scopedLineId = lidRaw as LineId;
              if (dirRaw && dirRaw !== 'ALL') {
                scopedDirection = dirRaw as DirectionId;
              }
            }
          }
          const scopePayload: { lineId?: LineId; direction?: DirectionId } = scopedLineId
            ? scopedDirection
              ? { lineId: scopedLineId, direction: scopedDirection }
              : { lineId: scopedLineId }
            : {};

          const activeScopedHolds = Object.entries(scopedStationHolds ?? {})
            .filter(([key, val]) => Boolean(val) && key.startsWith(`${st.id}:`))
            .map(([key]) => {
              const [, lid, dir] = key.split(':');
              return { key, lineId: lid as LineId, direction: dir as DirectionId };
            });

          const stationBlockers = getStationFatalBlockers(
            st.id,
            scopedLineId,
            scopedDirection,
            safetyCtx,
          );

          return (
            <div className="atos-console-section">
              <div className="atos-entity-head">
                <div>
                  <div className="atos-entity-title">
                    <span>{st.nameJa}</span>
                    {st.isJunction && (
                      <span className="atos-scenario-diff" style={{ color: 'var(--atos-warn-soft)', borderColor: 'var(--atos-warn-border)', backgroundColor: 'var(--atos-warn-bg)' }}>
                        信号場
                      </span>
                    )}
                    {isHeld && (
                      <span className="atos-scenario-diff" style={{ color: 'var(--atos-danger-soft)', borderColor: 'var(--atos-danger-border)', backgroundColor: 'var(--atos-danger-bg)' }}>
                        駅抑止中
                      </span>
                    )}
                  </div>
                  <div className="atos-entity-sub">
                    {st.nameEn} · {st.ward} · 現在停車 {stoppedCount}本
                  </div>
                  {numberEntries.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, marginTop: 4 }}>
                      {numberEntries.map(([lid, code]) => (
                        <span
                          key={lid}
                          className="atos-line-code"
                          style={{
                            backgroundColor: '#0B1016',
                            color: '#E5ECF3',
                            border: `1px solid ${LINES[lid].color}`,
                          }}
                        >
                          {code}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="atos-btn atos-btn--xs atos-btn--active"
                  onClick={() => onOpenInterlocking(st.id)}
                >
                  連動盤を開く
                </button>
              </div>

              {activeScopedHolds.length > 0 && (
                <div className="atos-scoped-holds" aria-label="路線・方向別の抑止状態">
                  {activeScopedHolds.map((h) => {
                    const lineDef = LINES[h.lineId];
                    const lineShort = lineDef?.shortName ?? h.lineId;
                    const dirText = lineDef?.directionLabels[h.direction] ?? h.direction;
                    const pillBlockers = getStationFatalBlockers(
                      st.id,
                      h.lineId,
                      h.direction,
                      safetyCtx,
                    );
                    const isHazard = pillBlockers.length > 0;
                    return (
                      <span
                        key={h.key}
                        className="atos-scoped-hold-pill"
                        style={
                          isHazard
                            ? {
                                borderColor: '#EF4444',
                                backgroundColor: '#2C1114',
                                color: '#FCA5A5',
                              }
                            : undefined
                        }
                      >
                        <span>
                          {isHazard ? '⛔ ' : ''}
                          {lineShort} {dirText} 抑止中
                        </span>
                        <SafetyActionButton
                          guardLevel={safetyGuardLevel}
                          fatalBlocker={pillBlockers[0] ?? null}
                          remainingSec={getBlockerRemainingSec(pillBlockers[0])}
                          onBlockedNotice={onSafetyBlockedNotice}
                          dataSafetyRole="console-scoped-hold-release"
                          className="atos-scoped-hold-release"
                          title={
                            isHazard
                              ? `安全確認中（${pillBlockers[0].title}）`
                              : `${lineShort} ${dirText}の抑止を解除`
                          }
                          ariaLabel={`${lineShort} ${dirText}の抑止を解除`}
                          onExecute={() =>
                            onDispatch({
                              type: 'RESUME_STATION',
                              stationId: st.id,
                              lineId: h.lineId,
                              direction: h.direction,
                            })
                          }
                        >
                          ×
                        </SafetyActionButton>
                      </span>
                    );
                  })}
                </div>
              )}

              <div className="atos-entity-sub">
                折返対応路線:{' '}
                {st.canTurnbackLines.length > 0
                  ? st.canTurnbackLines.map((l) => LINES[l].shortName).join(' / ')
                  : 'なし'}
              </div>

              <div className="atos-scope-row">
                <label className="atos-scope-label" htmlFor="atos-station-scope-select">
                  抑止対象
                </label>
                <select
                  id="atos-station-scope-select"
                  className="atos-select"
                  value={stationScope}
                  onChange={(e) => setStationScope(e.target.value)}
                >
                  <option value="">全路線・両方向</option>
                  {servingLines.map((lid) => {
                    const lDef = LINES[lid];
                    return (
                      <optgroup key={lid} label={`${lDef.id} ${lDef.nameJa}`}>
                        <option value={`${lid}:ALL`}>{lDef.shortName}（全方向）</option>
                        {lDef.directions.map((dir) => (
                          <option key={`${lid}:${dir}`} value={`${lid}:${dir}`}>
                            {lDef.shortName} {lDef.directionLabels[dir] ?? dir}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                </select>
              </div>

              {stationBlockers.map((b, idx) => (
                <div key={`${b.code}-${idx}`} className="atos-fatal-warn-banner" role="alert">
                  ⛔ {b.title}（強行再開すると重大保安事故・即業務停止）
                </div>
              ))}

              <div className="atos-btn-grid">
                <button
                  type="button"
                  className="atos-btn atos-btn--sm atos-btn--warn"
                  title="抑止（一時停止）"
                  onClick={() =>
                    onDispatch({
                      type: 'HOLD_STATION',
                      stationId: st.id,
                      ...scopePayload,
                    })
                  }
                >
                  {scopedLineId ? '選択範囲を抑止' : '駅抑止'}
                </button>
                <SafetyActionButton
                  guardLevel={safetyGuardLevel}
                  fatalBlocker={stationBlockers[0] ?? null}
                  remainingSec={getBlockerRemainingSec(stationBlockers[0])}
                  onBlockedNotice={onSafetyBlockedNotice}
                  dataSafetyRole="console-resume-station"
                  className="atos-btn atos-btn--sm atos-btn--ok"
                  onExecute={() =>
                    onDispatch({
                      type: 'RESUME_STATION',
                      stationId: st.id,
                      ...scopePayload,
                    })
                  }
                >
                  {scopedLineId ? '選択範囲を解除' : '駅抑止解除'}
                </SafetyActionButton>
              </div>
              <SafetyActionButton
                guardLevel={safetyGuardLevel}
                fatalBlocker={stationBlockers[0] ?? null}
                remainingSec={getBlockerRemainingSec(stationBlockers[0])}
                onBlockedNotice={onSafetyBlockedNotice}
                dataSafetyRole="console-resume-station-25"
                className="atos-btn atos-btn--sm"
                onExecute={() =>
                  onDispatch({
                    type: 'RESUME_STATION',
                    stationId: st.id,
                    ...scopePayload,
                    caution25: true,
                  })
                }
              >
                {scopedLineId ? '選択範囲 安全確認 25km/h 再開' : '安全確認 25km/h 再開'}
              </SafetyActionButton>

              {isHebikubo && (
                <div style={{ marginTop: 4, paddingTop: 6, borderTop: '1px solid var(--atos-border-subtle)' }}>
                  <div className="atos-section-label" style={{ marginBottom: 4 }}>
                    平面交差 優先制御（JO/JS）
                  </div>
                  <div className="atos-sort-tabs">
                    {(
                      [
                        ['FIFO', '先着(FIFO)'],
                        ['JO_PRIORITY', '横須賀優先'],
                        ['JS_PRIORITY', '湘南新宿優先'],
                      ] as Array<[JunctionPriorityMode, string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        className={`atos-btn atos-btn--xs ${jnMode === mode ? 'atos-btn--active' : ''}`}
                        onClick={() =>
                          onDispatch({
                            type: 'SET_JUNCTION_PRIORITY',
                            stationId: 'hebikubo-jn',
                            mode,
                          })
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* SECTION SELECTED */}
        {tab === 'OPS' && selection.kind === 'SECTION' && sectionInfo && (() => {
          const line = LINES[selection.lineId];
          const fromName = STATIONS[selection.fromStationId]?.nameJa ?? selection.fromStationId;
          const toName = STATIONS[selection.toStationId]?.nameJa ?? selection.toStationId;
          const dirPayload: { direction?: DirectionId } =
            sectionDirection !== 'ALL' ? { direction: sectionDirection } : {};
          const dirFilter = sectionDirection !== 'ALL' ? sectionDirection : undefined;

          const sectionBlockers = getSectionFatalBlockers(
            selection.lineId,
            selection.fromStationId,
            selection.toStationId,
            dirFilter,
            safetyCtx,
          );
          const tsrFatalBlocker =
            getTsrFatalBlocker(
              selection.lineId,
              selection.fromStationId,
              selection.toStationId,
              null,
              safetyCtx,
            ) ??
            getTsrFatalBlocker(
              selection.lineId,
              selection.fromStationId,
              selection.toStationId,
              60,
              safetyCtx,
            );

          return (
            <div className="atos-console-section">
              <div className="atos-entity-head">
                <div>
                  <div className="atos-entity-title">
                    <span
                      className="atos-line-code"
                      style={{
                        backgroundColor: line.color,
                        color:
                          selection.lineId === 'JB' || selection.lineId === 'JY'
                            ? '#0B1016'
                            : '#F8FAFC',
                      }}
                    >
                      {selection.lineId}
                    </span>
                    <span>
                      {fromName} 〜 {toName}
                    </span>
                  </div>
                  <div className="atos-entity-sub">
                    {line.nameJa} · 閉塞 {sectionInfo.segBlocks.length}区間 / 在線 {sectionInfo.occCount}本
                    {sectionInfo.suspended ? ' · 見合わせ中' : ''}
                    {sectionInfo.signalFailed ? ' · 信号故障中' : ''}
                  </div>
                </div>
                <button
                  type="button"
                  className="atos-btn atos-btn--xs"
                  onClick={() => onOpenInterlocking(selection.fromStationId)}
                >
                  連動盤
                </button>
              </div>

              <div className="atos-scope-row">
                <label className="atos-scope-label" htmlFor="atos-section-dir-select">
                  対象方向
                </label>
                <select
                  id="atos-section-dir-select"
                  className="atos-select"
                  value={sectionDirection}
                  onChange={(e) => setSectionDirection(e.target.value as 'ALL' | DirectionId)}
                >
                  <option value="ALL">{line.isLoop ? '内外両方向' : '上下両方向'}</option>
                  {line.directions.map((dir) => (
                    <option key={dir} value={dir}>
                      {line.directionLabels[dir] ?? dir}
                    </option>
                  ))}
                </select>
              </div>

              {sectionBlockers.map((b, idx) => (
                <div key={`${b.code}-${idx}`} className="atos-fatal-warn-banner" role="alert">
                  ⛔ {b.title}（強行再開すると重大保安事故・即業務停止）
                </div>
              ))}

              <div className="atos-btn-grid">
                <button
                  type="button"
                  className="atos-btn atos-btn--sm atos-btn--danger"
                  title="抑止（一時停止・運転見合わせ）"
                  onClick={() =>
                    onDispatch({
                      type: 'SUSPEND_SECTION',
                      lineId: selection.lineId,
                      fromStationId: selection.fromStationId,
                      toStationId: selection.toStationId,
                      ...dirPayload,
                      reason: '指令による区間抑止',
                    })
                  }
                >
                  運転見合わせ
                </button>
                <SafetyActionButton
                  guardLevel={safetyGuardLevel}
                  fatalBlocker={sectionBlockers[0] ?? null}
                  remainingSec={getBlockerRemainingSec(sectionBlockers[0])}
                  onBlockedNotice={onSafetyBlockedNotice}
                  dataSafetyRole="console-resume-section"
                  className="atos-btn atos-btn--sm atos-btn--ok"
                  onExecute={() =>
                    onDispatch({
                      type: 'RESUME_SECTION',
                      lineId: selection.lineId,
                      fromStationId: selection.fromStationId,
                      toStationId: selection.toStationId,
                      ...dirPayload,
                      caution25: true,
                    })
                  }
                >
                  運転再開 (25km確認)
                </SafetyActionButton>
              </div>

              <div style={{ marginTop: 4 }}>
                <div className="atos-section-label" style={{ marginBottom: 4 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    徐行規制 (<TermTip term="TSR" />)
                  </span>
                  <span className="tabular" style={{ color: sectionInfo.minTsr !== null ? 'var(--atos-warn-soft)' : 'var(--atos-text-muted)' }}>
                    {sectionInfo.minTsr !== null ? `現在 ${sectionInfo.minTsr}km/h` : '規制なし'}
                  </span>
                </div>
                {tsrFatalBlocker && (
                  <div className="atos-fatal-warn-banner" role="alert" style={{ marginBottom: 4 }}>
                    ⛔ 強風25m/s超：45km/h超・解除は重大保安事故（即業務停止）
                  </div>
                )}
                <div className="atos-btn-grid-4">
                  <SafetyActionButton
                    guardLevel={safetyGuardLevel}
                    fatalBlocker={getTsrFatalBlocker(
                      selection.lineId,
                      selection.fromStationId,
                      selection.toStationId,
                      null,
                      safetyCtx,
                    )}
                    onBlockedNotice={onSafetyBlockedNotice}
                    dataSafetyRole="console-tsr-clear"
                    className={`atos-btn atos-btn--xs ${sectionInfo.minTsr === null ? 'atos-btn--active' : ''}`}
                    onExecute={() =>
                      onDispatch({
                        type: 'SET_TSR',
                        lineId: selection.lineId,
                        fromStationId: selection.fromStationId,
                        toStationId: selection.toStationId,
                        ...dirPayload,
                        speedKmh: null,
                      })
                    }
                  >
                    解除
                  </SafetyActionButton>
                  {[25, 45, 60].map((spd) => {
                    const spdBlocker =
                      spd > 45
                        ? getTsrFatalBlocker(
                            selection.lineId,
                            selection.fromStationId,
                            selection.toStationId,
                            spd,
                            safetyCtx,
                          )
                        : null;
                    return (
                      <SafetyActionButton
                        key={spd}
                        guardLevel={safetyGuardLevel}
                        fatalBlocker={spdBlocker}
                        onBlockedNotice={onSafetyBlockedNotice}
                        dataSafetyRole={`console-tsr-${spd}`}
                        className={`atos-btn atos-btn--xs tabular ${sectionInfo.minTsr === spd ? 'atos-btn--warn' : ''}`}
                        onExecute={() =>
                          onDispatch({
                            type: 'SET_TSR',
                            lineId: selection.lineId,
                            fromStationId: selection.fromStationId,
                            toStationId: selection.toStationId,
                            ...dirPayload,
                            speedKmh: spd,
                            reason: `${spd}km/h 徐行手配`,
                          })
                        }
                      >
                        {spd}km
                      </SafetyActionButton>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })()}

        {/* THROUGH SERVICES TAB */}
        {tab === 'THROUGH' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="atos-section-label">広域直通運転・特殊系統切替</div>
            {THROUGH_SERVICES_META.map((meta) => {
              const value = throughServices[meta.key];
              const isAbnormal = value !== meta.normalIsTrue;
              return (
                <div
                  key={meta.key}
                  className={`atos-through-card${isAbnormal ? ' is-abnormal' : ''}`}
                >
                  <div className="atos-through-head">
                    <span className="atos-through-name">{meta.title}</span>
                    <button
                      type="button"
                      className={`atos-btn atos-btn--xs ${
                        isAbnormal ? 'atos-btn--ok' : 'atos-btn--warn'
                      }`}
                      onClick={() =>
                        onDispatch({
                          type: 'SET_THROUGH_SERVICE',
                          key: meta.key,
                          active: !value,
                        })
                      }
                    >
                      {value ? meta.actionToFalse : meta.actionToTrue}
                    </button>
                  </div>
                  <div
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: isAbnormal ? 'var(--atos-warn-soft)' : 'var(--atos-ok-soft)',
                    }}
                  >
                    状態: {value ? meta.onLabel : meta.offLabel}
                  </div>
                  <div className="atos-through-desc">{value ? meta.onDesc : meta.offDesc}</div>
                </div>
              );
            })}
          </div>
        )}

        {/* DEPOT EXTRA LAUNCHER TAB */}
        {tab === 'DEPOT' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="atos-section-label">車両基地 臨時特発出区（全8拠点）</div>
            {depots.map((depot) => {
              const { lineId, direction } = getDepotForm(depot);
              const validDirs = getValidDirectionsForDepot(depot.id, depot.stationId, lineId);
              const isEmpty = depot.spareCount <= 0;
              const coolingSec = Math.ceil(depot.cooldownRemainingSec ?? 0);
              const isCooling = coolingSec > 0;
              const returningCount = depot.returningCount ?? 0;

              return (
                <div key={depot.id} className="atos-depot-card">
                  <div className="atos-depot-head">
                    <span className="atos-depot-name">{depot.nameJa}</span>
                    <div className="atos-depot-badges">
                      {returningCount > 0 && depot.nextSpareReturnSec != null && (
                        <span
                          className="atos-depot-returning tabular"
                          title={`帰庫・再整備中の予備編成 ${returningCount}本`}
                        >
                          帰庫復帰 あと{Math.max(1, Math.ceil(depot.nextSpareReturnSec / 60))}分
                        </span>
                      )}
                      {isCooling && (
                        <span
                          className="atos-depot-cooldown tabular"
                          title={`次回臨時出区まで残り約${coolingSec}秒`}
                        >
                          準備中 {coolingSec}s
                        </span>
                      )}
                      <span className={`atos-depot-spare${isEmpty ? ' is-empty' : ''}`}>
                        予備: {depot.spareCount}本
                      </span>
                    </div>
                  </div>
                  <div className="atos-field-row">
                    <select
                      className="atos-select"
                      value={lineId}
                      onChange={(e) => updateDepotForm(depot, { lineId: e.target.value as LineId })}
                      aria-label={`${depot.nameJa} 出区路線`}
                    >
                      {depot.supportedLines.map((lid) => (
                        <option key={lid} value={lid}>
                          {lid} {LINES[lid].shortName}
                        </option>
                      ))}
                    </select>
                    <select
                      className="atos-select"
                      value={direction}
                      onChange={(e) =>
                        updateDepotForm(depot, { direction: e.target.value as DirectionId })
                      }
                      aria-label={`${depot.nameJa} 出区方向`}
                    >
                      {validDirs.map((dir) => (
                        <option key={dir} value={dir}>
                          {getDirectionText(lineId, dir)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className={`atos-btn atos-btn--sm tabular ${
                        isCooling ? 'atos-btn--warn' : 'atos-btn--active'
                      }`}
                      disabled={isEmpty || isCooling}
                      title={
                        isEmpty
                          ? '予備編成が枯渇しています'
                          : isCooling
                            ? `出区準備中（残り ${coolingSec}秒）`
                            : `臨時出区（基地から増発）: ${depot.nameJa}`
                      }
                      onClick={() =>
                        onDispatch({
                          type: 'DISPATCH_EXTRA',
                          depotId: depot.id,
                          lineId,
                          direction,
                        })
                      }
                    >
                      {isCooling ? `準備中 ${coolingSec}s` : '臨時出区'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {lastResult && (
        <div
          className={`atos-feedback-strip ${lastResult.ok ? 'is-ok' : 'is-err'}`}
          role="status"
          aria-live="polite"
        >
          <span style={{ fontWeight: 800 }}>{lastResult.ok ? '✓' : '✕'}</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={lastResult.message}>
            {lastResult.message}
          </span>
        </div>
      )}
    </section>
  );
};

export default DispatchConsole;
