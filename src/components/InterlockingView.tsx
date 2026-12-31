/**
 * TOKYO ATOS-23 — Electronic Interlocking VDU Panel
 * (src/components/InterlockingView.tsx)
 *
 * Authentic JR East matte dark electronic interlocking schematic (viewBox 1100x440)
 * covering all 15 major hubs (quick switcher pills) and all 78 stations/junctions.
 */

import React, { useEffect, useMemo, useState } from 'react';
import type {
  BlockSection,
  DepotId,
  DepotSnapshotEntry,
  DirectionId,
  DispatchCommand,
  IncidentState,
  InterlockingRouteDef,
  JunctionPriorityMode,
  LineId,
  PlatformTrack,
  SafetyGuardLevel,
  SignalAspect,
  SignalSystem,
  StationCrowdState,
  StationDepotLink,
  StationLayout,
  StationSignalDef,
  TrackNetwork,
  TrainState,
  TurnoutDef,
  WeatherState,
} from '../sim/types';
import { LINES } from '../sim/data/lines';
import { MAJOR_HUB_IDS, STATIONS } from '../sim/data/stations';
import { getValidDirectionsForDepot } from '../sim/dispatch';
import { platformSupportsLineDir } from '../sim/interlocking';
import {
  getRouteFatalBlockers,
  getStationFatalBlockers,
  getTrainFatalBlockers,
  type SafetyEvalContext,
} from '../sim/safety';
import { formatSignalIndication } from '../sim/signaling';
import SafetyActionButton from './SafetyActionButton';
import TermTip from './TermTip';

export interface InterlockingViewProps {
  stationId: string;
  onStationChange: (stationId: string) => void;
  stationLayouts: Record<string, StationLayout>;
  blocks: Record<string, BlockSection>;
  trains: TrainState[];
  depots: DepotSnapshotEntry[];
  junctionPriority: Record<string, JunctionPriorityMode>;
  selectedTrainId: string | null;
  onSelectTrain: (trainId: string) => void;
  onDispatch: (cmd: DispatchCommand) => void;
  stationCrowd?: StationCrowdState | null;
  stationCrowds?: Record<string, StationCrowdState>;
  incidents?: IncidentState[];
  weather?: WeatherState;
  stationHeld?: Record<string, boolean>;
  scopedStationHolds?: Record<string, boolean>;
  network?: TrackNetwork;
  safetyGuardLevel?: SafetyGuardLevel;
  onSafetyBlockedNotice?: (msg: string) => void;
}

type RouteFilterMode = 'ALL' | 'HOME' | 'STARTER' | 'SPECIAL';

interface ContextBadge {
  label: string;
  tone: 'info' | 'warn' | 'alert' | 'muted';
}

const MAJOR_HUB_SET = new Set<string>(MAJOR_HUB_IDS);
const ALL_STATION_LIST = Object.values(STATIONS);
const MAJOR_HUB_STATIONS = MAJOR_HUB_IDS.map((id) => STATIONS[id]).filter(
  (s): s is NonNullable<typeof s> => Boolean(s),
);
const OTHER_STATIONS = ALL_STATION_LIST.filter((s) => !MAJOR_HUB_SET.has(s.id));

const SIGNAL_ASPECT_COLORS: Record<SignalAspect, string> = {
  R: '#EF4444',
  YY: '#F97316',
  Y: '#FACC15',
  YG: '#A3E635',
  G: '#22C55E',
};

const SIGNAL_ASPECT_LABELS: Record<SignalAspect, string> = {
  R: '停止',
  YY: '警戒',
  Y: '注意',
  YG: '減速',
  G: '進行',
};

const ASPECT_FALLBACK_LIMIT_KMH: Record<SignalAspect, number> = {
  G: 90,
  YG: 75,
  Y: 45,
  YY: 25,
  R: 0,
};

const SIGNAL_SYSTEM_ORDER: readonly SignalSystem[] = ['D-ATC', 'CS-ATC', 'ATS-P'];

const SIGNAL_SYSTEM_BADGE_STYLES: Record<
  SignalSystem,
  { bg: string; border: string; text: string; title: string }
> = {
  'D-ATC': {
    bg: '#0C2636',
    border: '#0284C7',
    text: '#38BDF8',
    title: '保安装置: D-ATC (デジタルATC・車内速度指示)',
  },
  'CS-ATC': {
    bg: '#0A291F',
    border: '#059669',
    text: '#34D399',
    title: '保安装置: CS-ATC (車内信号式ATC・速度指示)',
  },
  'ATS-P': {
    bg: '#1E242E',
    border: '#475569',
    text: '#CBD5E1',
    title: '保安装置: ATS-P (自動列車停止装置・5現示色灯)',
  },
};

const SIGNAL_KIND_LABELS: Record<StationSignalDef['kind'], string> = {
  HOME: '場内',
  STARTER: '出発',
  SHUNT: '入換',
};

const JUNCTION_PRIORITY_OPTIONS: Array<{
  mode: JunctionPriorityMode;
  label: string;
  shortLabel: string;
}> = [
  { mode: 'FIFO', label: '先着順 (FIFO)', shortLabel: 'FIFO' },
  { mode: 'JO_PRIORITY', label: '横須賀線優先', shortLabel: 'JO優先' },
  { mode: 'JS_PRIORITY', label: '湘南新宿優先', shortLabel: 'JS優先' },
];

const HUB_SHORT_NAMES: Record<string, string> = {
  'higashi-jujo': '東十条',
  'shin-kiba': '新木場',
  'hebikubo-jn': '蛇窪(信)',
};

const INTERLOCKING_STYLES = `
@keyframes atos-il-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
@keyframes atos-il-dash-pulse {
  0%, 100% { opacity: 0.95; }
  50% { opacity: 0.48; }
}
@keyframes atos-il-crowd-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
.atos-il-track--faulted {
  animation: atos-il-pulse 0.85s ease-in-out infinite;
}
.atos-il-track--suspended {
  animation: atos-il-dash-pulse 1.3s ease-in-out infinite;
}
.atos-il-track--sigfail {
  animation: atos-il-dash-pulse 1.6s ease-in-out infinite;
}
.atos-il-crowd-fill--critical,
.atos-il-hub-dot--crowd {
  animation: atos-il-crowd-pulse 1.1s ease-in-out infinite;
}
.atos-il-hub-pill:hover {
  background-color: #1A2532 !important;
  border-color: #475569 !important;
}
.atos-il-signal:hover .atos-il-signal-ring {
  stroke: #E2E8F0 !important;
  stroke-width: 1.5 !important;
}
.atos-il-route-btn:hover:not(:disabled) {
  border-color: #64748B !important;
  background-color: #1A2430 !important;
}
.atos-il-action-btn:hover:not(:disabled) {
  filter: brightness(1.12);
}
`;

function getLineColor(lineId: LineId | undefined): string {
  if (!lineId) return '#64748B';
  return LINES[lineId]?.color ?? '#64748B';
}

function getDirectionLabel(lineId: LineId, direction: DirectionId): string {
  const line = LINES[lineId];
  return line?.directionLabels[direction] ?? direction;
}

function getStationSignalSystems(stationId: string, layout: StationLayout): SignalSystem[] {
  const systems = new Set<SignalSystem>();
  for (const line of Object.values(LINES)) {
    if (line.stations.includes(stationId)) {
      systems.add(line.signalSystem);
    }
  }
  for (const plat of layout.platforms) {
    for (const lineId of plat.lineIds) {
      const sys = LINES[lineId]?.signalSystem;
      if (sys) systems.add(sys);
    }
  }
  for (const sig of layout.signals) {
    const sys = LINES[sig.lineId]?.signalSystem;
    if (sys) systems.add(sys);
  }
  return SIGNAL_SYSTEM_ORDER.filter((sys) => systems.has(sys));
}

function getContextBadges(stationId: string, layout: StationLayout): ContextBadge[] {
  const badges: ContextBadge[] = [];
  switch (stationId) {
    case 'tokyo':
      badges.push({ label: '地下ホーム B5F/B4F', tone: 'info' });
      badges.push({ label: '頭端式 (JC/JE)', tone: 'muted' });
      break;
    case 'shinjuku':
      badges.push({ label: '8面16線 折返中線', tone: 'info' });
      badges.push({ label: '特急専用 5-6番線', tone: 'muted' });
      break;
    case 'shinagawa':
      badges.push({ label: '折返中線 (2/14)', tone: 'info' });
      badges.push({ label: '田町電留連絡', tone: 'muted' });
      break;
    case 'ueno':
      badges.push({ label: '地平13-17番線', tone: 'warn' });
      badges.push({ label: '高架・地平2層', tone: 'muted' });
      break;
    case 'ochanomizu':
      badges.push({ label: '急行/緩行 異常時渡り線', tone: 'warn' });
      badges.push({ label: '方向別複々線', tone: 'info' });
      break;
    case 'nakano':
      badges.push({ label: '緩急接続・中線', tone: 'info' });
      badges.push({ label: '中野電車区連絡', tone: 'muted' });
      break;
    case 'osaki':
      badges.push({ label: '車両C入出区', tone: 'info' });
      badges.push({ label: 'りんかい直通', tone: 'muted' });
      break;
    case 'kinshicho':
      badges.push({ label: '電留線連絡', tone: 'muted' });
      break;
    case 'higashi-jujo':
    case 'kamata':
      badges.push({ label: '中線折返 (2-3)', tone: 'info' });
      break;
    case 'oku':
      badges.push({ label: '尾久車両C入出区', tone: 'info' });
      break;
    case 'shin-kiba':
      badges.push({ label: '中線折返・待避', tone: 'info' });
      break;
    case 'hebikubo-jn':
      badges.push({ label: '平面交差 (JO/JS)', tone: 'alert' });
      badges.push({ label: '信号場・旅客なし', tone: 'warn' });
      break;
    default:
      if (layout.platforms.some((p) => p.isUnderground)) {
        badges.push({ label: '地下ホーム', tone: 'info' });
      }
      if (layout.platforms.some((p) => p.isGroundTerminal)) {
        badges.push({ label: '地平ホーム', tone: 'warn' });
      }
      break;
  }
  return badges;
}

function getBadgeColors(tone: ContextBadge['tone']): { bg: string; border: string; text: string } {
  switch (tone) {
    case 'alert':
      return { bg: '#2C1114', border: '#991B1B', text: '#FCA5A5' };
    case 'warn':
      return { bg: '#2B1F0A', border: '#92400E', text: '#FCD34D' };
    case 'info':
      return { bg: '#0E2233', border: '#1D4ED8', text: '#93C5FD' };
    default:
      return { bg: '#151D27', border: '#334155', text: '#CBD5E1' };
  }
}

function computePlatformBarHeight(platforms: PlatformTrack[]): number {
  if (platforms.length <= 1) return 24;
  const ys = Array.from(new Set(platforms.map((p) => p.y))).sort((a, b) => a - b);
  let minGap = 999;
  for (let i = 1; i < ys.length; i += 1) {
    const gap = ys[i] - ys[i - 1];
    if (gap > 0 && gap < minGap) {
      minGap = gap;
    }
  }
  if (!Number.isFinite(minGap) || minGap > 100) return 24;
  return Math.max(13, Math.min(24, minGap - 4));
}

function getShortPlatformLabel(label: string, compact: boolean): string {
  if (!compact) return label;
  const idx = label.indexOf('(');
  if (idx > 0) {
    const num = label.slice(0, idx).trim();
    const inner = label.slice(idx + 1).replace(')', '').trim();
    const clipped = inner.length > 9 ? `${inner.slice(0, 9)}…` : inner;
    return `${num} ${clipped}`;
  }
  return label.length > 14 ? `${label.slice(0, 14)}…` : label;
}

function clampBladeEndpoint(
  x1: number,
  y1: number,
  tx: number,
  ty: number,
  maxLen: number,
): { x: number; y: number } {
  const dx = tx - x1;
  const dy = ty - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-3) return { x: x1, y: y1 };
  const len = Math.min(maxLen, dist * 0.45);
  return { x: x1 + (dx / dist) * len, y: y1 + (dy / dist) * len };
}

function formatDelayBadge(delaySec: number): string | null {
  const mins = Math.round(delaySec / 60);
  if (mins >= 1) return `+${mins}`;
  return null;
}

type IlCrowdTone = 'normal' | 'busy' | 'critical';

interface IlCrowdMeta {
  pct: number;
  barPct: number;
  waitingStr: string;
  tone: IlCrowdTone;
  fillColor: string;
  textColor: string;
  bgColor: string;
  borderColor: string;
  entryRestricted: boolean;
  tooltip: string;
}

function isHubCrowdAlert(crowd: StationCrowdState | null | undefined): boolean {
  if (!crowd) return false;
  return (
    crowd.entryRestricted ||
    crowd.level === 'CRITICAL' ||
    crowd.level === 'RESTRICTED'
  );
}

function getIlCrowdMeta(crowd: StationCrowdState): IlCrowdMeta {
  const pct = Math.max(0, Math.round(crowd.crowdPct));
  const barPct = Math.min(100, pct);
  const waitingStr = Math.max(0, Math.round(crowd.waitingPassengers)).toLocaleString('ja-JP');
  const capacityStr = Math.max(0, Math.round(crowd.capacity)).toLocaleString('ja-JP');
  const peakPct = Math.max(0, Math.round(crowd.peakCrowdPct));
  const isCritical = isHubCrowdAlert(crowd) || pct >= 80;
  const isBusy = !isCritical && pct >= 55;

  const tone: IlCrowdTone = isCritical ? 'critical' : isBusy ? 'busy' : 'normal';
  const fillColor = isCritical ? '#EF4444' : isBusy ? '#F59E0B' : '#10B981';
  const textColor = isCritical ? '#FCA5A5' : isBusy ? '#FCD34D' : '#6EE7B7';
  const bgColor = isCritical ? '#230D10' : isBusy ? '#1E1608' : '#0A1A14';
  const borderColor = isCritical ? '#991B1B' : isBusy ? '#92400E' : '#065F46';

  const tooltip = [
    `ホーム混雑 ${pct}%`,
    `滞留 約${waitingStr}人 / 定員 ${capacityStr}人`,
    `ピーク ${peakPct}%`,
    crowd.entryRestricted ? '入場規制中' : '',
  ]
    .filter(Boolean)
    .join(' | ');

  return {
    pct,
    barPct,
    waitingStr,
    tone,
    fillColor,
    textColor,
    bgColor,
    borderColor,
    entryRestricted: crowd.entryRestricted,
    tooltip,
  };
}

function getHubIndicatorColor(
  hubId: string,
  layout: StationLayout | undefined,
  blocks: Record<string, BlockSection>,
  trains: TrainState[],
  hubCrowd?: StationCrowdState | null,
): { color: string | null; crowdAlert: boolean } {
  let hasAlert = false;
  let hasWarn = false;
  const crowdAlert = hubId !== 'hebikubo-jn' && isHubCrowdAlert(hubCrowd);
  for (const tr of trains) {
    if (tr.state === 'FINISHED' || tr.state === 'CANCELLED') continue;
    if (tr.currentStationId === hubId) {
      if (tr.state === 'FAULTED') return { color: '#EF4444', crowdAlert };
      if (tr.heldByDispatcher || tr.state === 'HELD') hasWarn = true;
    }
  }
  if (layout) {
    for (const p of layout.platforms) {
      if (p.faulted) return { color: '#EF4444', crowdAlert };
      if (p.held) hasWarn = true;
      const blk = blocks[p.blockId];
      if (blk?.suspended) hasAlert = true;
      if (blk?.signalFailed) hasWarn = true;
    }
    if (hasAlert) return { color: '#DC2626', crowdAlert };
  }
  if (crowdAlert) return { color: '#EF4444', crowdAlert: true };
  if (hasWarn) return { color: '#F59E0B', crowdAlert: false };
  return { color: null, crowdAlert: false };
}

const DEFAULT_IL_WEATHER: WeatherState = {
  condition: 'CLEAR',
  precipitationMmH: 0,
  windSpeedMs: 0,
  rainCells: [],
  windZones: [],
  timeOfDayPhase: 'DAY',
  lightingOverride: 'AUTO',
};

export function InterlockingView({
  stationId,
  onStationChange,
  stationLayouts,
  blocks,
  trains,
  depots,
  junctionPriority,
  selectedTrainId,
  onSelectTrain,
  onDispatch,
  stationCrowd = null,
  stationCrowds,
  incidents,
  weather,
  stationHeld: _stationHeld,
  scopedStationHolds: _scopedStationHolds,
  network,
  safetyGuardLevel = 'APPRENTICE',
  onSafetyBlockedNotice,
}: InterlockingViewProps): React.ReactElement {
  const [selectedPlatformId, setSelectedPlatformId] = useState<string | null>(null);
  const [hoveredSignalId, setHoveredSignalId] = useState<string | null>(null);
  const [routeFilter, setRouteFilter] = useState<RouteFilterMode>('ALL');
  const [activeDepotPickerId, setActiveDepotPickerId] = useState<DepotId | null>(null);
  const [depotFormState, setDepotFormState] = useState<
    Partial<Record<DepotId, { lineId: LineId; direction: DirectionId }>>
  >({});

  useEffect(() => {
    setSelectedPlatformId(null);
    setHoveredSignalId(null);
    setActiveDepotPickerId(null);
    setRouteFilter('ALL');
  }, [stationId]);

  const station = STATIONS[stationId];
  const layout = stationLayouts[stationId];

  const trainById = useMemo(() => {
    const map = new Map<string, TrainState>();
    for (const t of trains) {
      map.set(t.id, t);
    }
    return map;
  }, [trains]);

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
      weather: weather ?? DEFAULT_IL_WEATHER,
    };
  }, [network, blocks, stationLayouts, junctionPriority, trains, incidents, weather]);

  const getBlockerRemainingSec = (blocker: { incidentId?: string } | null | undefined): number | null => {
    if (!blocker?.incidentId || !incidents) return null;
    const inc = incidents.find((i) => i.id === blocker.incidentId && i.active && !i.resolved);
    return inc ? inc.remainingSec : null;
  };

  const depotById = useMemo(() => {
    const map = new Map<DepotId, DepotSnapshotEntry>();
    for (const d of depots) {
      map.set(d.id, d);
    }
    return map;
  }, [depots]);

  const selectedTrain = selectedTrainId ? trainById.get(selectedTrainId) ?? null : null;

  // Compute layout-derived lookups and interlocking state directly on every render
  // so in-place simulation mutations (route locks, aspects, turnouts, holds) reflect immediately.
  const platformById = new Map<string, PlatformTrack>();
  const platformByBlockId = new Map<string, PlatformTrack>();
  const signalById = new Map<string, StationSignalDef>();
  const routeById = new Map<string, InterlockingRouteDef>();
  const turnoutById = new Map<string, TurnoutDef>();
  const lockedBlockIds = new Set<string>();
  const lockedSignalIds = new Set<string>();
  const lockedRouteIds = new Set<string>();
  const trainsByPlatformId = new Map<string, TrainState[]>();

  if (layout) {
    for (const p of layout.platforms) {
      platformById.set(p.id, p);
      platformByBlockId.set(p.blockId, p);
      if (p.lockedRouteId) {
        lockedBlockIds.add(p.blockId);
      }
      const list: TrainState[] = [];
      const seen = new Set<string>();
      const pushTrain = (tid: string | null | undefined): void => {
        if (!tid || seen.has(tid)) return;
        const tr = trainById.get(tid);
        if (!tr || tr.state === 'FINISHED' || tr.state === 'CANCELLED') return;
        seen.add(tid);
        list.push(tr);
      };
      pushTrain(p.occupiedByTrainId);
      const blk = blocks[p.blockId];
      if (blk) {
        for (const tid of blk.occupiedByTrainIds) {
          pushTrain(tid);
        }
      }
      for (const tr of trains) {
        if (
          tr.currentStationId === stationId &&
          tr.assignedPlatformId === p.id &&
          (tr.state === 'STOPPED_STATION' ||
            tr.state === 'HELD' ||
            tr.state === 'TURNBACK' ||
            tr.state === 'FAULTED')
        ) {
          pushTrain(tr.id);
        }
      }
      trainsByPlatformId.set(p.id, list);
    }

    for (const s of layout.signals) {
      signalById.set(s.id, s);
    }

    for (const r of layout.routes) {
      routeById.set(r.id, r);
      if (r.locked) {
        lockedRouteIds.add(r.id);
        lockedSignalIds.add(r.signalId);
        for (const bid of r.blockIds) {
          lockedBlockIds.add(bid);
        }
      }
    }

    for (const to of layout.turnouts) {
      turnoutById.set(to.id, to);
    }
  }

  const lockedState = { lockedBlockIds, lockedSignalIds, lockedRouteIds };

  const activePlatform =
    layout && selectedPlatformId
      ? layout.platforms.find((p) => p.id === selectedPlatformId) ?? null
      : null;

  const filteredRoutes: InterlockingRouteDef[] = !layout
    ? []
    : routeFilter === 'ALL'
      ? layout.routes
      : routeFilter === 'HOME'
        ? layout.routes.filter((r) => signalById.get(r.signalId)?.kind === 'HOME')
        : routeFilter === 'STARTER'
          ? layout.routes.filter((r) => signalById.get(r.signalId)?.kind === 'STARTER')
          : layout.routes.filter(
              (r) =>
                r.locked ||
                r.isDiamondCrossing ||
                r.id.includes('EMERG') ||
                r.id.includes('XOVER') ||
                r.turnoutSettings.some((ts) => ts.position === 'REVERSE'),
            );

  const occupiedTrainIds = new Set<string>();
  for (const list of trainsByPlatformId.values()) {
    for (const t of list) occupiedTrainIds.add(t.id);
  }
  const stats = layout
    ? {
        occupiedTrains: occupiedTrainIds.size,
        lockedRoutes: lockedState.lockedRouteIds.size,
        heldSignals: layout.signals.filter((s) => s.heldByDispatcher).length,
      }
    : { occupiedTrains: 0, lockedRoutes: 0, heldSignals: 0 };

  const getDepotForm = (dl: StationDepotLink): { lineId: LineId; direction: DirectionId } => {
    const existing = depotFormState[dl.depotId];
    const info = depotById.get(dl.depotId);
    const defaultLine = dl.supportedLines[0] ?? 'JY';
    const validLine =
      existing && dl.supportedLines.includes(existing.lineId) ? existing.lineId : defaultLine;
    const validDirs = getValidDirectionsForDepot(
      dl.depotId,
      info?.stationId ?? stationId,
      validLine,
    );
    const validDir =
      existing && validDirs.includes(existing.direction) ? existing.direction : validDirs[0];
    return { lineId: validLine, direction: validDir };
  };

  const updateDepotForm = (
    dl: StationDepotLink,
    patch: Partial<{ lineId: LineId; direction: DirectionId }>,
  ): void => {
    const cur = getDepotForm(dl);
    const info = depotById.get(dl.depotId);
    const nextLine = patch.lineId ?? cur.lineId;
    const validDirs = getValidDirectionsForDepot(
      dl.depotId,
      info?.stationId ?? stationId,
      nextLine,
    );
    const nextDir =
      patch.direction && validDirs.includes(patch.direction)
        ? patch.direction
        : validDirs.includes(cur.direction)
          ? cur.direction
          : validDirs[0];
    setDepotFormState((prev) => ({
      ...prev,
      [dl.depotId]: { lineId: nextLine, direction: nextDir },
    }));
  };

  const handleDispatchExtra = (dl: StationDepotLink): void => {
    const info = depotById.get(dl.depotId);
    const spare = info?.spareCount ?? 0;
    const cooldownSec = info?.cooldownRemainingSec ?? 0;
    if (spare <= 0 || cooldownSec > 0) return;
    const { lineId, direction } = getDepotForm(dl);
    onDispatch({
      type: 'DISPATCH_EXTRA',
      depotId: dl.depotId,
      lineId,
      direction,
    });
    setActiveDepotPickerId(null);
  };

  const handleSvgDepotClick = (
    dl: StationDepotLink,
    spareCount: number,
    cooldownRemainingSec: number,
  ): void => {
    if (spareCount <= 0 || cooldownRemainingSec > 0) return;
    if (dl.supportedLines.length <= 1) {
      const lineId = dl.supportedLines[0];
      if (!lineId) return;
      const info = depotById.get(dl.depotId);
      const validDirs = getValidDirectionsForDepot(
        dl.depotId,
        info?.stationId ?? stationId,
        lineId,
      );
      const direction = validDirs[0] ?? 'DOWN';
      onDispatch({
        type: 'DISPATCH_EXTRA',
        depotId: dl.depotId,
        lineId,
        direction,
      });
    } else {
      setActiveDepotPickerId((prev) => (prev === dl.depotId ? null : dl.depotId));
    }
  };

  const handleStationSwitch = (nextId: string): void => {
    setSelectedPlatformId(null);
    setHoveredSignalId(null);
    setActiveDepotPickerId(null);
    setRouteFilter('ALL');
    onStationChange(nextId);
  };

  const getTrackVisual = (
    trackId: string,
    blockId: string | undefined,
    isUnderground: boolean | undefined,
  ): {
    stroke: string;
    strokeWidth: number;
    dashArray?: string;
    className: string;
    opacity: number;
    coreHighlight: boolean;
    title: string;
  } => {
    const isBuffer = trackId.startsWith('BUF_');
    if (isBuffer) {
      return {
        stroke: '#94A3B8',
        strokeWidth: 3,
        className: 'atos-il-track atos-il-track--buffer',
        opacity: 0.9,
        coreHighlight: false,
        title: '車止め',
      };
    }

    const turnoutMatch = trackId.startsWith('SW_') ? turnoutById.get(trackId.slice(3)) : undefined;
    const isInactiveTurnoutLeg =
      turnoutMatch !== undefined && turnoutMatch.position === 'NORMAL' && !turnoutMatch.locked;

    if (!blockId) {
      return {
        stroke: isUnderground ? '#253344' : '#2C3A4B',
        strokeWidth: 2.5,
        dashArray: isUnderground ? '6 3' : undefined,
        className: 'atos-il-track atos-il-track--stem',
        opacity: isInactiveTurnoutLeg ? 0.35 : 0.85,
        coreHighlight: false,
        title: trackId,
      };
    }

    const blk = blocks[blockId];
    const plat = platformByBlockId.get(blockId);
    const occupyingIds = new Set<string>(blk?.occupiedByTrainIds ?? []);
    if (plat?.occupiedByTrainId) occupyingIds.add(plat.occupiedByTrainId);
    let hasFaultedTrain = Boolean(plat?.faulted);
    for (const tid of occupyingIds) {
      if (trainById.get(tid)?.state === 'FAULTED') {
        hasFaultedTrain = true;
      }
    }

    const speedNote =
      blk?.tsrSpeedKmh !== null && blk?.tsrSpeedKmh !== undefined
        ? `徐行${blk.tsrSpeedKmh}km/h`
        : blk
          ? `制限${blk.baseSpeedLimitKmh}km/h`
          : '';
    const title = [
      plat ? plat.label : blockId,
      blk ? `現示:${blk.aspect}(${SIGNAL_ASPECT_LABELS[blk.aspect]})` : '',
      speedNote,
      occupyingIds.size > 0 ? `在線:${occupyingIds.size}本` : '空線',
      blk?.suspended ? '運転見合' : '',
      blk?.signalFailed ? '信号故障' : '',
    ]
      .filter(Boolean)
      .join(' | ');

    if (blk?.suspended) {
      return {
        stroke: '#DC2626',
        strokeWidth: 4,
        dashArray: '7 4',
        className: 'atos-il-track atos-il-track--suspended',
        opacity: 1,
        coreHighlight: false,
        title,
      };
    }
    if (blk?.signalFailed) {
      return {
        stroke: '#D97706',
        strokeWidth: 3.8,
        dashArray: '5 4',
        className: 'atos-il-track atos-il-track--sigfail',
        opacity: 1,
        coreHighlight: false,
        title,
      };
    }
    if (occupyingIds.size > 0 && hasFaultedTrain) {
      return {
        stroke: '#EF4444',
        strokeWidth: 5,
        className: 'atos-il-track atos-il-track--faulted',
        opacity: 1,
        coreHighlight: false,
        title,
      };
    }
    if (occupyingIds.size > 0) {
      return {
        stroke: '#F59E0B',
        strokeWidth: 4.5,
        className: 'atos-il-track atos-il-track--occupied',
        opacity: 1,
        coreHighlight: false,
        title,
      };
    }
    if (lockedState.lockedBlockIds.has(blockId)) {
      return {
        stroke: '#34D399',
        strokeWidth: 4,
        className: 'atos-il-track atos-il-track--locked',
        opacity: 1,
        coreHighlight: true,
        title,
      };
    }
    return {
      stroke: isUnderground ? '#2A3A4F' : '#334155',
      strokeWidth: 3,
      dashArray: isUnderground ? '6 3' : undefined,
      className: 'atos-il-track atos-il-track--idle',
      opacity: isInactiveTurnoutLeg ? 0.42 : 1,
      coreHighlight: false,
      title,
    };
  };

  if (!layout) {
    return (
      <section
        className="atos-il-panel"
        style={{
          backgroundColor: '#0B1016',
          color: '#E2E8F0',
          border: '1px solid #1E293B',
          borderRadius: 6,
          padding: 16,
          fontFamily: '"JetBrains Mono", "BIZ UDGothic", "Hiragino Kaku Gothic ProN", monospace',
        }}
      >
        <div style={{ fontSize: 13, color: '#94A3B8' }}>
          連動盤データが見つかりません: {stationId}
        </div>
      </section>
    );
  }

  const vbW = layout.viewBoxWidth || 1100;
  const vbH = layout.viewBoxHeight || 440;
  const isHebikubo = stationId === 'hebikubo-jn';
  const isJunctionStation = isHebikubo || Boolean(station?.isJunction);
  const resolvedStationCrowd: StationCrowdState | null = !isJunctionStation
    ? stationCrowds?.[stationId] ??
      (stationCrowd && (!stationCrowds || stationCrowd.stationId === stationId)
        ? stationCrowd
        : null)
    : null;
  const activeCrowdMeta = resolvedStationCrowd ? getIlCrowdMeta(resolvedStationCrowd) : null;
  const currentJunctionMode: JunctionPriorityMode = junctionPriority['hebikubo-jn'] ?? 'FIFO';
  const barH = computePlatformBarHeight(layout.platforms);
  const compactPlatforms = barH <= 15;
  const signalSystems = getStationSignalSystems(stationId, layout);
  const contextBadges = getContextBadges(stationId, layout);
  const undergroundPlatforms = layout.platforms.filter((p) => p.isUnderground);
  const groundPlatforms = layout.platforms.filter((p) => p.isGroundTerminal);
  const activePlatformTrains = activePlatform
    ? trainsByPlatformId.get(activePlatform.id) ?? []
    : [];
  const activeDepotForPicker = activeDepotPickerId
    ? layout.depotLinks.find((d) => d.depotId === activeDepotPickerId) ?? null
    : null;

  const undergroundBounds =
    undergroundPlatforms.length > 0
      ? {
          minY: Math.min(...undergroundPlatforms.map((p) => p.y)) - barH / 2 - 14,
          maxY: Math.max(...undergroundPlatforms.map((p) => p.y)) + barH / 2 + 8,
        }
      : null;
  const groundBounds =
    groundPlatforms.length > 0
      ? {
          minY: Math.min(...groundPlatforms.map((p) => p.y)) - barH / 2 - 14,
          maxY: Math.max(...groundPlatforms.map((p) => p.y)) + barH / 2 + 8,
        }
      : null;

  return (
    <section
      className="atos-il-panel"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        width: '100%',
        backgroundColor: '#0B1016',
        color: '#E2E8F0',
        border: '1px solid #1E293B',
        borderRadius: 6,
        padding: 10,
        boxSizing: 'border-box',
        fontFamily:
          '"JetBrains Mono", "SFMono-Regular", Consolas, "BIZ UDGothic", "Meiryo", monospace',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <style>{INTERLOCKING_STYLES}</style>

      {/* Station Switcher Bar: 15 Major Hub Quick Pills + All 78 Stations Select */}
      <div
        className="atos-il-switcher"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 4,
          paddingBottom: 6,
          borderBottom: '1px solid #1E293B',
        }}
      >
        <div
          className="atos-il-hub-pills"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 4,
            flex: '1 1 auto',
            minWidth: 0,
          }}
        >
          {MAJOR_HUB_IDS.map((hubId) => {
            const hub = STATIONS[hubId];
            if (!hub) return null;
            const isActive = hubId === stationId;
            const label = HUB_SHORT_NAMES[hubId] ?? hub.nameJa;
            const hubCrowd =
              hubId === 'hebikubo-jn'
                ? null
                : stationCrowds?.[hubId] ??
                  (stationCrowd?.stationId === hubId ? stationCrowd : null);
            const { color: dotColor, crowdAlert } = getHubIndicatorColor(
              hubId,
              stationLayouts[hubId],
              blocks,
              trains,
              hubCrowd,
            );
            const crowdTitleSuffix =
              hubCrowd && isHubCrowdAlert(hubCrowd)
                ? ` — 混雑 ${Math.max(0, Math.round(hubCrowd.crowdPct))}%${
                    hubCrowd.entryRestricted ? ' 入場規制中' : ''
                  }`
                : '';
            return (
              <button
                key={hubId}
                type="button"
                className={`atos-il-hub-pill${isActive ? ' atos-il-hub-pill--active' : ''}${
                  crowdAlert ? ' atos-il-hub-pill--crowded' : ''
                }`}
                onClick={() => handleStationSwitch(hubId)}
                title={`${hub.nameJa} (${hub.nameEn})${crowdTitleSuffix}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '3px 7px',
                  fontSize: 11,
                  fontWeight: isActive ? 700 : 500,
                  lineHeight: 1.25,
                  color: isActive ? '#F8FAFC' : '#94A3B8',
                  backgroundColor: isActive ? '#172536' : '#0F161F',
                  border: isActive
                    ? `1px solid ${hubId === 'hebikubo-jn' ? '#F59E0B' : '#34D399'}`
                    : '1px solid #243040',
                  borderRadius: 4,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                {dotColor && (
                  <span
                    className={`atos-il-hub-dot${crowdAlert ? ' atos-il-hub-dot--crowd' : ''}`}
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      backgroundColor: dotColor,
                      display: 'inline-block',
                      flexShrink: 0,
                      boxShadow: crowdAlert ? '0 0 0 1px rgba(239, 68, 68, 0.35)' : undefined,
                    }}
                  />
                )}
                {label}
              </button>
            );
          })}
        </div>

        <label
          className="atos-il-select-wrap"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11,
            color: '#94A3B8',
            flexShrink: 0,
          }}
        >
          <span>全駅</span>
          <select
            className="atos-il-select"
            value={stationId}
            onChange={(e) => handleStationSwitch(e.target.value)}
            aria-label="全78駅・信号場選択"
            style={{
              backgroundColor: '#0F161F',
              color: '#E2E8F0',
              border: '1px solid #334155',
              borderRadius: 4,
              padding: '3px 6px',
              fontSize: 11,
              fontFamily: 'inherit',
              maxWidth: 210,
              cursor: 'pointer',
            }}
          >
            <optgroup label={`主要拠点 (${MAJOR_HUB_STATIONS.length})`}>
              {MAJOR_HUB_STATIONS.map((st) => {
                const firstNum = Object.values(st.numbers)[0];
                return (
                  <option key={st.id} value={st.id}>
                    {st.nameJa}
                    {firstNum ? ` [${firstNum}]` : ' [信号場]'}
                  </option>
                );
              })}
            </optgroup>
            <optgroup label={`その他駅 (${OTHER_STATIONS.length})`}>
              {OTHER_STATIONS.map((st) => {
                const firstNum = Object.values(st.numbers)[0];
                return (
                  <option key={st.id} value={st.id}>
                    {st.nameJa}
                    {firstNum ? ` [${firstNum}]` : ''}
                  </option>
                );
              })}
            </optgroup>
          </select>
        </label>
      </div>

      {/* Station Header, Context Badges, Hebikubo Priority Switch & Counters */}
      <div
        className="atos-il-header"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          backgroundColor: '#0F161F',
          border: '1px solid #1E293B',
          borderRadius: 4,
          padding: '6px 10px',
        }}
      >
        <div
          className="atos-il-title-group"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
        >
          <span
            className="atos-il-station-name"
            style={{ fontSize: 15, fontWeight: 700, color: '#F8FAFC', letterSpacing: '0.03em' }}
          >
            {station?.nameJa ?? layout.nameJa}
          </span>
          {station?.nameEn && (
            <span
              className="atos-il-station-en"
              style={{ fontSize: 11, color: '#94A3B8', fontWeight: 500 }}
            >
              {station.nameEn}
            </span>
          )}
          {station && (
            <div
              className="atos-il-numbers"
              style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 3 }}
            >
              {(Object.entries(station.numbers) as Array<[LineId, string]>).map(
                ([lineId, code]) => (
                  <span
                    key={lineId}
                    className="atos-il-num-badge"
                    style={{
                      display: 'inline-block',
                      padding: '1px 4px',
                      fontSize: 10,
                      fontWeight: 700,
                      color: '#F1F5F9',
                      backgroundColor: '#0B1016',
                      border: `1.5px solid ${getLineColor(lineId)}`,
                      borderRadius: 3,
                      lineHeight: 1.2,
                    }}
                  >
                    {code}
                  </span>
                ),
              )}
            </div>
          )}
          {(signalSystems.length > 0 || contextBadges.length > 0) && (
            <div
              className="atos-il-context-badges"
              style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4 }}
            >
              {signalSystems.map((sys) => {
                const style = SIGNAL_SYSTEM_BADGE_STYLES[sys];
                return (
                  <span
                    key={`sigsys-${sys}`}
                    className={`atos-il-ctx-badge atos-il-sig-sys-badge atos-il-sig-sys-badge--${sys.toLowerCase()}`}
                    title={style.title}
                    style={{
                      fontSize: 10,
                      fontWeight: 700,
                      padding: '2px 6px',
                      borderRadius: 3,
                      backgroundColor: style.bg,
                      border: `1px solid ${style.border}`,
                      color: style.text,
                      letterSpacing: '0.02em',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {sys}
                  </span>
                );
              })}
              {contextBadges.map((badge) => {
                const c = getBadgeColors(badge.tone);
                return (
                  <span
                    key={badge.label}
                    className={`atos-il-ctx-badge atos-il-ctx-badge--${badge.tone}`}
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      padding: '2px 6px',
                      borderRadius: 3,
                      backgroundColor: c.bg,
                      border: `1px solid ${c.border}`,
                      color: c.text,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {badge.label}
                  </span>
                );
              })}
            </div>
          )}
          {station?.platformStyle && (
            <span
              className="atos-il-platform-style"
              style={{ fontSize: 10, color: '#64748B' }}
            >
              {station.platformStyle}
            </span>
          )}
        </div>

        <div
          className="atos-il-header-right"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
        >
          {isHebikubo && (
            <div
              className="atos-il-junction-ctrl"
              role="group"
              aria-label="蛇窪信号場 平面交差優先制御"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                backgroundColor: '#0B1016',
                border: '1px solid #92400E',
                borderRadius: 4,
                padding: '2px 4px',
              }}
            >
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  color: '#FCD34D',
                  padding: '0 4px',
                  whiteSpace: 'nowrap',
                }}
              >
                交差優先
              </span>
              {JUNCTION_PRIORITY_OPTIONS.map((opt) => {
                const active = currentJunctionMode === opt.mode;
                const activeBg =
                  opt.mode === 'JO_PRIORITY'
                    ? '#005696'
                    : opt.mode === 'JS_PRIORITY'
                      ? '#B91C1C'
                      : '#1E3A5F';
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    aria-pressed={active}
                    className={`atos-il-junction-btn${active ? ' atos-il-junction-btn--active' : ''}`}
                    onClick={() =>
                      onDispatch({
                        type: 'SET_JUNCTION_PRIORITY',
                        stationId: 'hebikubo-jn',
                        mode: opt.mode,
                      })
                    }
                    style={{
                      padding: '2px 7px',
                      fontSize: 10,
                      fontWeight: active ? 700 : 500,
                      color: active ? '#F8FAFC' : '#94A3B8',
                      backgroundColor: active ? activeBg : 'transparent',
                      border: active ? '1px solid #CBD5E1' : '1px solid transparent',
                      borderRadius: 3,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          {activeCrowdMeta && (
            <div
              className={`atos-il-crowd-pill atos-il-crowd-pill--${activeCrowdMeta.tone}${
                activeCrowdMeta.entryRestricted ? ' atos-il-crowd-pill--restricted' : ''
              }`}
              title={activeCrowdMeta.tooltip}
              aria-label={`ホーム混雑 ${activeCrowdMeta.pct}% 滞留 約${activeCrowdMeta.waitingStr}人${
                activeCrowdMeta.entryRestricted ? ' 入場規制中' : ''
              }`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '2px 7px',
                backgroundColor: activeCrowdMeta.bgColor,
                border: `1px solid ${activeCrowdMeta.borderColor}`,
                borderRadius: 4,
                fontSize: 10,
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
              }}
            >
              <span
                className="atos-il-crowd-label"
                style={{ color: '#94A3B8', fontWeight: 600 }}
              >
                ホーム混雑
              </span>
              <span
                className="atos-il-crowd-bar"
                aria-hidden="true"
                style={{
                  position: 'relative',
                  width: 44,
                  height: 5,
                  borderRadius: 2,
                  backgroundColor: '#0B1016',
                  border: '1px solid #243040',
                  overflow: 'hidden',
                  flexShrink: 0,
                }}
              >
                <span
                  className={`atos-il-crowd-fill atos-il-crowd-fill--${activeCrowdMeta.tone}`}
                  style={{
                    display: 'block',
                    width: `${activeCrowdMeta.barPct}%`,
                    height: '100%',
                    backgroundColor: activeCrowdMeta.fillColor,
                    transition: 'width 260ms ease, background-color 200ms ease',
                  }}
                />
              </span>
              <span
                className="atos-il-crowd-pct"
                style={{
                  color: activeCrowdMeta.textColor,
                  fontWeight: 700,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {`混雑 ${activeCrowdMeta.pct}%`}
              </span>
              {activeCrowdMeta.entryRestricted && (
                <span
                  className="atos-il-crowd-badge"
                  style={{
                    display: 'inline-block',
                    padding: '1px 4px',
                    fontSize: 9,
                    fontWeight: 800,
                    color: '#FEE2E2',
                    backgroundColor: '#7F1D1D',
                    border: '1px solid #EF4444',
                    borderRadius: 2,
                    letterSpacing: '0.02em',
                  }}
                >
                  入場規制
                </span>
              )}
            </div>
          )}

          <div
            className="atos-il-stats"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 11,
              color: '#94A3B8',
            }}
          >
            <span>
              在線 <strong style={{ color: stats.occupiedTrains > 0 ? '#FBBF24' : '#CBD5E1' }}>{stats.occupiedTrains}</strong>
            </span>
            <span>
              鎖錠進路 <strong style={{ color: stats.lockedRoutes > 0 ? '#34D399' : '#CBD5E1' }}>{stats.lockedRoutes}</strong>
            </span>
            <span>
              抑止信号 <strong style={{ color: stats.heldSignals > 0 ? '#F87171' : '#CBD5E1' }}>{stats.heldSignals}</strong>
            </span>
          </div>

          <div
            className="atos-il-station-hold"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
          >
            <button
              type="button"
              className="atos-il-action-btn"
              onClick={() => onDispatch({ type: 'HOLD_STATION', stationId })}
              style={{
                padding: '2px 7px',
                fontSize: 10,
                fontWeight: 700,
                color: '#FCA5A5',
                backgroundColor: '#2A1215',
                border: '1px solid #7F1D1D',
                borderRadius: 3,
                cursor: 'pointer',
              }}
            >
              駅抑止
            </button>
            {(() => {
              const stBlocker = getStationFatalBlockers(stationId, undefined, undefined, safetyCtx)[0] ?? null;
              return (
                <SafetyActionButton
                  guardLevel={safetyGuardLevel}
                  fatalBlocker={stBlocker}
                  remainingSec={getBlockerRemainingSec(stBlocker)}
                  onBlockedNotice={onSafetyBlockedNotice}
                  dataSafetyRole="il-resume-station"
                  className="atos-il-action-btn"
                  onExecute={() => onDispatch({ type: 'RESUME_STATION', stationId })}
                  style={{
                    padding: '2px 7px',
                    fontSize: 10,
                    fontWeight: 600,
                    color: '#A7F3D0',
                    backgroundColor: '#0D261F',
                    border: '1px solid #065F46',
                    borderRadius: 3,
                    cursor: 'pointer',
                  }}
                >
                  解除
                </SafetyActionButton>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Main Electronic Interlocking SVG Canvas (1100 x 440) */}
      <div
        className="atos-il-canvas-wrap"
        style={{
          position: 'relative',
          width: '100%',
          backgroundColor: '#080C12',
          border: '1px solid #1E293B',
          borderRadius: 4,
          overflow: 'hidden',
        }}
      >
        <svg
          className="atos-il-svg"
          viewBox={`0 0 ${vbW} ${vbH}`}
          width="100%"
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={`${station?.nameJa ?? layout.nameJa} 電子連動盤配線図`}
          style={{ display: 'block', width: '100%', height: 'auto', backgroundColor: '#0B1016' }}
        >
          {/* Layer 1: Zone background bands (underground / ground terminal / diamond crossing) */}
          {undergroundBounds && (
            <rect
              className="atos-il-zone-underground"
              x={20}
              y={undergroundBounds.minY}
              width={vbW - 40}
              height={undergroundBounds.maxY - undergroundBounds.minY}
              rx={4}
              fill="#070B10"
              stroke="#1E293B"
              strokeWidth={1}
              strokeDasharray="6 4"
            />
          )}
          {groundBounds && (
            <rect
              className="atos-il-zone-ground"
              x={20}
              y={groundBounds.minY}
              width={vbW - 40}
              height={groundBounds.maxY - groundBounds.minY}
              rx={4}
              fill="#101720"
              stroke="#263344"
              strokeWidth={1}
            />
          )}
          {isHebikubo && (
            <g className="atos-il-zone-crossing">
              <rect
                x={276}
                y={104}
                width={288}
                height={232}
                rx={4}
                fill="#111822"
                stroke="#3F4E62"
                strokeWidth={1}
                strokeDasharray="5 4"
              />
              {/* Exact diamond crossing intersection at (453.6, 220) */}
              <polygon
                points="453.6,210 462.6,220 453.6,230 444.6,220"
                fill="#1C1414"
                stroke={
                  currentJunctionMode === 'JO_PRIORITY'
                    ? '#0070C0'
                    : currentJunctionMode === 'JS_PRIORITY'
                      ? '#E21F26'
                      : '#F59E0B'
                }
                strokeWidth={1.4}
              />
              <line x1={449.5} y1={215.5} x2={457.7} y2={224.5} stroke="#EF4444" strokeWidth={1.4} />
              <line x1={457.7} y1={215.5} x2={449.5} y2={224.5} stroke="#EF4444" strokeWidth={1.4} />
            </g>
          )}

          {/* Layer 2: Track Circuits & Buffer Stops */}
          <g className="atos-il-tracks">
            {layout.tracks.map((t) => {
              const vis = getTrackVisual(t.id, t.blockId, t.isUnderground);
              return (
                <g key={t.id} opacity={vis.opacity}>
                  <path
                    d={t.d}
                    fill="none"
                    stroke={vis.stroke}
                    strokeWidth={vis.strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={vis.dashArray}
                    className={vis.className}
                  >
                    <title>{vis.title}</title>
                  </path>
                  {vis.coreHighlight && (
                    <path
                      d={t.d}
                      fill="none"
                      stroke="#ECFDF5"
                      strokeWidth={1.15}
                      strokeLinecap="round"
                      pointerEvents="none"
                    />
                  )}
                </g>
              );
            })}
          </g>

          {/* Layer 3: Turnout Blades & Lock Indicators */}
          <g className="atos-il-turnouts">
            {layout.turnouts.map((to) => {
              const isReverse = to.position === 'REVERSE';
              const normalEnd = clampBladeEndpoint(to.x1, to.y1, to.x2, to.y2, 34);
              const reverseEnd = clampBladeEndpoint(to.x1, to.y1, to.branchX, to.branchY, 34);
              const activeEnd = isReverse ? reverseEnd : normalEnd;
              const inactiveEnd = isReverse ? normalEnd : reverseEnd;
              const linkedBlk = to.linkedBlockId ? blocks[to.linkedBlockId] : undefined;
              const activeColor = linkedBlk?.suspended
                ? '#DC2626'
                : linkedBlk && linkedBlk.occupiedByTrainIds.length > 0
                  ? '#F59E0B'
                  : to.locked
                    ? '#34D399'
                    : '#F8FAFC';
              return (
                <g key={to.id} className="atos-il-turnout">
                  <title>
                    {`${to.label} | ${isReverse ? '反位 (REVERSE)' : '定位 (NORMAL)'} | ${
                      to.locked ? `鎖錠中 (${to.lockedByRouteId ?? ''})` : '解錠'
                    }`}
                  </title>
                  <line
                    x1={to.x1}
                    y1={to.y1}
                    x2={inactiveEnd.x}
                    y2={inactiveEnd.y}
                    stroke="#334155"
                    strokeWidth={2}
                    strokeDasharray="3 2"
                    strokeLinecap="round"
                  />
                  <line
                    x1={to.x1}
                    y1={to.y1}
                    x2={activeEnd.x}
                    y2={activeEnd.y}
                    stroke={activeColor}
                    strokeWidth={3}
                    strokeLinecap="round"
                  />
                  <circle
                    cx={to.x1}
                    cy={to.y1}
                    r={to.locked ? 4 : 3}
                    fill={to.locked ? '#34D399' : '#0F161F'}
                    stroke={to.locked ? '#ECFDF5' : '#94A3B8'}
                    strokeWidth={1.2}
                  />
                  {to.locked && (
                    <circle
                      cx={to.x1}
                      cy={to.y1 - 7}
                      r={2.4}
                      fill="#34D399"
                      stroke="#0B1016"
                      strokeWidth={0.8}
                    >
                      <title>鎖錠</title>
                    </circle>
                  )}
                  {isHebikubo && (
                    <text
                      x={to.x1 + (to.x1 < 400 ? -6 : 6)}
                      y={to.y1 - 9}
                      textAnchor={to.x1 < 400 ? 'end' : 'start'}
                      fontSize={9}
                      fill={to.locked ? '#6EE7B7' : '#94A3B8'}
                      fontWeight={600}
                    >
                      {to.label.split(' ')[0]}
                    </text>
                  )}
                </g>
              );
            })}
          </g>

          {/* Layer 4: Platforms & Live Train Capsules */}
          <g className="atos-il-platforms">
            {layout.platforms.map((p) => {
              const platTrains = trainsByPlatformId.get(p.id) ?? [];
              const firstTrain = platTrains[0] ?? null;
              const isSelectedPlat = selectedPlatformId === p.id;
              const isLockedPlat =
                Boolean(p.lockedRouteId) || lockedState.lockedBlockIds.has(p.blockId);
              const isFaulted =
                p.faulted || platTrains.some((t) => t.state === 'FAULTED');
              const isHeld =
                p.held || platTrains.some((t) => t.heldByDispatcher || t.state === 'HELD');
              const isOccupied = platTrains.length > 0 || Boolean(p.occupiedByTrainId);
              const isCircuitTag = isHebikubo;

              const primaryColor = getLineColor(p.lineIds[0]);
              const secondaryColor = p.lineIds[1] ? getLineColor(p.lineIds[1]) : null;
              const borderStroke = isSelectedPlat
                ? '#38BDF8'
                : isFaulted
                  ? '#EF4444'
                  : isHeld
                    ? '#DC2626'
                    : isOccupied
                      ? '#F59E0B'
                      : isLockedPlat
                        ? '#34D399'
                        : p.isUnderground
                          ? '#2E4057'
                          : '#2B3A4D';
              const bgFill = isSelectedPlat
                ? '#162738'
                : isFaulted
                  ? '#261114'
                  : isOccupied
                    ? '#1C1810'
                    : p.isUnderground
                      ? '#0C1219'
                      : p.isGroundTerminal
                        ? '#171E28'
                        : '#121A24';

              const platTags: Array<{ text: string; bg: string; fg: string }> = [];
              if (p.faulted) platTags.push({ text: '故障', bg: '#7F1D1D', fg: '#FECACA' });
              if (p.held) platTags.push({ text: '抑止', bg: '#7F1D1D', fg: '#FCA5A5' });
              if (!isCircuitTag) {
                if (p.isUnderground) platTags.push({ text: '地下', bg: '#162235', fg: '#93C5FD' });
                if (p.isGroundTerminal) {
                  platTags.push({ text: '地平', bg: '#2B1F0E', fg: '#FCD34D' });
                } else if (p.isDepotLink) {
                  platTags.push({ text: '入出区', bg: '#152524', fg: '#6EE7B7' });
                } else if (p.isTurnback) {
                  platTags.push({ text: '折返', bg: '#1A2433', fg: '#CBD5E1' });
                }
              }

              const displayH = isCircuitTag ? 22 : barH;
              const displayTopY = p.y - displayH / 2;
              const tagCount = Math.min(2, platTags.length);
              const capsuleW = Math.min(126, Math.max(92, p.width * 0.28));
              const capsuleX = isCircuitTag
                ? p.x + p.width - capsuleW - 4 - tagCount * 28
                : p.x + p.width / 2 - capsuleW / 2 + 28;
              const capsuleH = Math.max(11, displayH - 3);
              const capsuleY = p.y - capsuleH / 2;

              return (
                <g
                  key={p.id}
                  className={`atos-il-platform${isSelectedPlat ? ' atos-il-platform--selected' : ''}${
                    isOccupied ? ' atos-il-platform--occupied' : ''
                  }${isHeld ? ' atos-il-platform--held' : ''}${
                    isFaulted ? ' atos-il-platform--faulted' : ''
                  }`}
                  onClick={() => setSelectedPlatformId(p.id)}
                  style={{ cursor: 'pointer' }}
                  role="button"
                  tabIndex={0}
                  aria-label={`${p.label} 番線`}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedPlatformId(p.id);
                    }
                  }}
                >
                  <title>
                    {`${p.label} | ${p.lengthM}m | ${p.lineIds.join('/')}${
                      isOccupied && firstTrain
                        ? ` | 在線: ${firstTrain.trainNumber}`
                        : ' | 空線'
                    }${isHeld ? ' | 抑止' : ''}${isFaulted ? ' | 故障' : ''}`}
                  </title>
                  <rect
                    x={p.x}
                    y={displayTopY}
                    width={p.width}
                    height={displayH}
                    rx={isCircuitTag ? 3 : 2}
                    fill={bgFill}
                    stroke={borderStroke}
                    strokeWidth={isSelectedPlat ? 1.8 : 1}
                    strokeDasharray={p.isUnderground && !isSelectedPlat ? '4 2' : undefined}
                  />
                  {/* Left line color strip */}
                  <rect
                    x={p.x + 1}
                    y={displayTopY + 1}
                    width={4}
                    height={secondaryColor ? (displayH - 2) / 2 : displayH - 2}
                    fill={primaryColor}
                    rx={1}
                  />
                  {secondaryColor && (
                    <rect
                      x={p.x + 1}
                      y={displayTopY + 1 + (displayH - 2) / 2}
                      width={4}
                      height={(displayH - 2) / 2}
                      fill={secondaryColor}
                    />
                  )}
                  {/* Platform Label */}
                  <text
                    x={p.x + 9}
                    y={p.y + (compactPlatforms && !isCircuitTag ? 3.2 : 3.6)}
                    fontSize={compactPlatforms && !isCircuitTag ? 9.2 : 10.2}
                    fontWeight={600}
                    fill={isOccupied ? '#FDE68A' : '#CBD5E1'}
                    pointerEvents="none"
                  >
                    {getShortPlatformLabel(p.label, compactPlatforms || isCircuitTag)}
                  </text>

                  {/* Right micro-badges */}
                  {platTags.length > 0 && (
                    <g pointerEvents="none">
                      {platTags.slice(0, 2).reduce<{ x: number; nodes: React.ReactNode[] }>(
                        (acc, tag) => {
                          const tw = tag.text.length * 9 + 7;
                          const tx = acc.x - tw;
                          const badgeH = Math.min(12, displayH - 2);
                          acc.nodes.push(
                            <g key={tag.text}>
                              <rect
                                x={tx}
                                y={displayTopY + (displayH - badgeH) / 2}
                                width={tw}
                                height={badgeH}
                                rx={2}
                                fill={tag.bg}
                                stroke={tag.fg}
                                strokeWidth={0.5}
                                strokeOpacity={0.55}
                              />
                              <text
                                x={tx + tw / 2}
                                y={p.y + 3}
                                textAnchor="middle"
                                fontSize={8.2}
                                fontWeight={700}
                                fill={tag.fg}
                              >
                                {tag.text}
                              </text>
                            </g>,
                          );
                          acc.x = tx - 3;
                          return acc;
                        },
                        { x: p.x + p.width - 4, nodes: [] },
                      ).nodes}
                    </g>
                  )}

                  {/* Train Capsule */}
                  {firstTrain && (() => {
                    const trLineColor = getLineColor(firstTrain.lineId);
                    const isTrSelected = selectedTrainId === firstTrain.id;
                    const trFaulted = firstTrain.state === 'FAULTED';
                    const trHeld =
                      firstTrain.heldByDispatcher || firstTrain.state === 'HELD';
                    const delayStr = formatDelayBadge(firstTrain.delaySec);
                    const badgeLabel = trFaulted
                      ? '故障'
                      : trHeld
                        ? '抑止'
                        : firstTrain.state === 'TURNBACK'
                          ? '折返'
                          : null;

                    return (
                      <g
                        className={`atos-il-train-capsule${
                          isTrSelected ? ' atos-il-train-capsule--selected' : ''
                        }${trFaulted ? ' atos-il-train-capsule--faulted' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedPlatformId(p.id);
                          onSelectTrain(firstTrain.id);
                        }}
                        style={{ cursor: 'pointer' }}
                        role="button"
                        tabIndex={0}
                        aria-label={`列車 ${firstTrain.trainNumber} ${firstTrain.destinationName}行き`}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            setSelectedPlatformId(p.id);
                            onSelectTrain(firstTrain.id);
                          }
                        }}
                      >
                        <title>
                          {`${firstTrain.trainNumber} (${LINES[firstTrain.lineId]?.shortName ?? firstTrain.lineId}) ${firstTrain.destinationName}行 | ${firstTrain.speedKmh.toFixed(0)}km/h | 遅延${Math.round(firstTrain.delaySec / 60)}分${platTrains.length > 1 ? ` (他${platTrains.length - 1}本)` : ''}`}
                        </title>
                        <rect
                          x={capsuleX}
                          y={capsuleY}
                          width={capsuleW}
                          height={capsuleH}
                          rx={2}
                          fill={
                            trFaulted
                              ? '#450A0A'
                              : trHeld
                                ? '#3B1510'
                                : isTrSelected
                                  ? '#0F2A44'
                                  : '#261C08'
                          }
                          stroke={
                            isTrSelected
                              ? '#38BDF8'
                              : trFaulted
                                ? '#EF4444'
                                : trHeld
                                  ? '#F87171'
                                  : '#F59E0B'
                          }
                          strokeWidth={isTrSelected ? 1.8 : 1.1}
                        />
                        <rect
                          x={capsuleX + 1}
                          y={capsuleY + 1}
                          width={4}
                          height={capsuleH - 2}
                          fill={trLineColor}
                          rx={1}
                        />
                        <text
                          x={capsuleX + 8}
                          y={p.y + 3.2}
                          fontSize={compactPlatforms && !isCircuitTag ? 8.8 : 9.6}
                          fontWeight={700}
                          fill="#F8FAFC"
                        >
                          {firstTrain.trainNumber}
                        </text>
                        {(delayStr || badgeLabel) && (
                          <text
                            x={capsuleX + capsuleW - 4}
                            y={p.y + 3}
                            textAnchor="end"
                            fontSize={8.2}
                            fontWeight={700}
                            fill={
                              trFaulted || trHeld
                                ? '#FCA5A5'
                                : delayStr
                                  ? '#FBBF24'
                                  : '#93C5FD'
                            }
                          >
                            {badgeLabel ?? delayStr}
                          </text>
                        )}
                      </g>
                    );
                  })()}
                </g>
              );
            })}
          </g>

          {/* Layer 5: Depot Links (clickable spare count & extra train dispatch) */}
          <g className="atos-il-depots">
            {layout.depotLinks.map((dl) => {
              const info = depotById.get(dl.depotId);
              const spare = info?.spareCount ?? 0;
              const cooldownSec = info?.cooldownRemainingSec ?? 0;
              const isCoolingDown = cooldownSec > 0;
              const cooldownCeil = Math.ceil(cooldownSec);
              const cardW = 148;
              const cardH = 44;
              const cardX = Math.max(8, Math.min(dl.x - 24, vbW - cardW - 8));
              const cardY = Math.max(8, Math.min(dl.y - 22, vbH - cardH - 8));
              const shortLabel =
                dl.label.length > 12 ? `${dl.label.slice(0, 12)}…` : dl.label;
              const canDispatch = spare > 0 && !isCoolingDown;
              const btnW = isCoolingDown ? 64 : 54;
              const btnX = cardX + cardW - btnW - 6;
              return (
                <g key={dl.depotId} className="atos-il-depot">
                  <title>
                    {`${dl.label} | 予備編成: ${spare}本 | 対応: ${dl.supportedLines.join('/')}${
                      isCoolingDown ? ` | 準備中 ${cooldownCeil}s` : ''
                    }`}
                  </title>
                  <rect
                    x={cardX}
                    y={cardY}
                    width={cardW}
                    height={cardH}
                    rx={4}
                    fill="#101822"
                    stroke={
                      activeDepotPickerId === dl.depotId
                        ? '#38BDF8'
                        : isCoolingDown
                          ? '#F59E0B'
                          : '#334155'
                    }
                    strokeWidth={activeDepotPickerId === dl.depotId ? 1.6 : 1.1}
                  />
                  <rect
                    x={cardX + 1}
                    y={cardY + 1}
                    width={4}
                    height={cardH - 2}
                    rx={1}
                    fill={getLineColor(dl.supportedLines[0])}
                  />
                  <text
                    x={cardX + 10}
                    y={cardY + 15}
                    fontSize={9.5}
                    fontWeight={700}
                    fill="#E2E8F0"
                  >
                    {shortLabel}
                  </text>
                  <text
                    x={cardX + 10}
                    y={cardY + 32}
                    fontSize={9.5}
                    fontWeight={600}
                    fill={isCoolingDown ? '#F59E0B' : spare > 0 ? '#34D399' : '#64748B'}
                  >
                    {`予備: ${spare}本`}
                  </text>
                  <g
                    role="button"
                    tabIndex={canDispatch ? 0 : -1}
                    aria-label={
                      isCoolingDown
                        ? `${dl.label} 臨時出区 準備中 ${cooldownCeil}s`
                        : `${dl.label} 臨時出区`
                    }
                    aria-disabled={!canDispatch}
                    onClick={() => handleSvgDepotClick(dl, spare, cooldownSec)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSvgDepotClick(dl, spare, cooldownSec);
                      }
                    }}
                    style={{ cursor: canDispatch ? 'pointer' : 'not-allowed' }}
                  >
                    <rect
                      x={btnX}
                      y={cardY + 21}
                      width={btnW}
                      height={18}
                      rx={3}
                      fill={isCoolingDown ? '#2B1D07' : canDispatch ? '#064E3B' : '#1E293B'}
                      stroke={isCoolingDown ? '#F59E0B' : canDispatch ? '#34D399' : '#475569'}
                      strokeWidth={0.9}
                    />
                    <text
                      x={btnX + btnW / 2}
                      y={cardY + 33}
                      textAnchor="middle"
                      fontSize={isCoolingDown ? 8.5 : 9}
                      fontWeight={700}
                      fill={isCoolingDown ? '#F59E0B' : canDispatch ? '#ECFDF5' : '#64748B'}
                    >
                      {isCoolingDown
                        ? `準備中 ${cooldownCeil}s`
                        : dl.supportedLines.length > 1
                          ? '出区…'
                          : '臨時出区'}
                    </text>
                  </g>
                </g>
              );
            })}
          </g>

          {/* Layer 6: Clickable Signal Heads (R/YY/Y/YG/G + H Hold Marker) */}
          <g className="atos-il-signals">
            {layout.signals.map((sig) => {
              const displayAspect: SignalAspect = sig.heldByDispatcher ? 'R' : sig.aspect;
              const linkedPlatform = sig.linkedPlatformId
                ? platformById.get(sig.linkedPlatformId)
                : undefined;
              const linkedBlock = linkedPlatform ? blocks[linkedPlatform.blockId] : undefined;
              const aspectFallback = ASPECT_FALLBACK_LIMIT_KMH[displayAspect];
              const rawAtcLimitKmh =
                displayAspect === 'R'
                  ? 0
                  : linkedBlock && linkedBlock.atcLimitKmh > 0
                    ? displayAspect === 'G'
                      ? linkedBlock.atcLimitKmh
                      : Math.min(linkedBlock.atcLimitKmh, aspectFallback)
                    : aspectFallback;
              const indication = formatSignalIndication(sig.lineId, displayAspect, rawAtcLimitKmh);
              const lampColor = indication.color;
              const isShunt = sig.kind === 'SHUNT';
              const isLockedSig = lockedState.lockedSignalIds.has(sig.id);
              const isHovered = hoveredSignalId === sig.id;
              const r = isShunt ? 4.2 : 5;
              const housingW = isShunt ? 12 : 14;
              const housingH = isShunt ? 10 : 12;
              return (
                <g
                  key={sig.id}
                  className={`atos-il-signal${sig.heldByDispatcher ? ' atos-il-signal--held' : ''}${
                    isHovered ? ' atos-il-signal--hovered' : ''
                  }`}
                  transform={`translate(${sig.x}, ${sig.y})`}
                  role="button"
                  tabIndex={0}
                  aria-label={`${sig.label} 信号 ${indication.fullLabel}${
                    sig.heldByDispatcher ? ' 手動抑止中' : ''
                  }`}
                  onMouseEnter={() => setHoveredSignalId(sig.id)}
                  onMouseLeave={() =>
                    setHoveredSignalId((prev) => (prev === sig.id ? null : prev))
                  }
                  onFocus={() => setHoveredSignalId(sig.id)}
                  onBlur={() =>
                    setHoveredSignalId((prev) => (prev === sig.id ? null : prev))
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onDispatch({
                      type: 'MANUAL_TOGGLE_SIGNAL_HOLD',
                      stationId,
                      signalId: sig.id,
                      held: !sig.heldByDispatcher,
                    });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onDispatch({
                        type: 'MANUAL_TOGGLE_SIGNAL_HOLD',
                        stationId,
                        signalId: sig.id,
                        held: !sig.heldByDispatcher,
                      });
                    }
                  }}
                  style={{ cursor: 'pointer' }}
                >
                  <title>
                    {`${sig.label} (${SIGNAL_KIND_LABELS[sig.kind]}) | ${
                      indication.isAtc ? '速度指示' : '現示'
                    }: ${indication.fullLabel}${
                      sig.heldByDispatcher ? ' [手動抑止中]' : ''
                    } — クリックで抑止切替`}
                  </title>
                  {/* Expanded hit target */}
                  <circle cx={0} cy={0} r={14} fill="transparent" pointerEvents="all" />
                  {/* Hover feedback ring */}
                  {isHovered && (
                    <rect
                      className="atos-il-signal-hover-ring"
                      x={-housingW / 2 - 3.5}
                      y={-housingH / 2 - 3.5}
                      width={housingW + 7}
                      height={housingH + 7}
                      rx={isShunt ? 4.5 : 8}
                      fill={
                        sig.heldByDispatcher
                          ? 'rgba(239, 68, 68, 0.14)'
                          : 'rgba(103, 232, 249, 0.14)'
                      }
                      stroke={sig.heldByDispatcher ? '#FCA5A5' : '#67E8F9'}
                      strokeWidth={1.3}
                      pointerEvents="none"
                    />
                  )}
                  {/* Locked route halo */}
                  {isLockedSig && !sig.heldByDispatcher && (
                    <circle
                      cx={0}
                      cy={0}
                      r={r + 3.2}
                      fill="none"
                      stroke="#34D399"
                      strokeWidth={1.2}
                      strokeOpacity={0.85}
                      pointerEvents="none"
                    />
                  )}
                  {/* Signal housing */}
                  <rect
                    className="atos-il-signal-ring"
                    x={-housingW / 2}
                    y={-housingH / 2}
                    width={housingW}
                    height={housingH}
                    rx={isShunt ? 2 : 5}
                    fill="#070A0E"
                    stroke={
                      isHovered
                        ? '#E2E8F0'
                        : sig.heldByDispatcher
                          ? '#EF4444'
                          : '#64748B'
                    }
                    strokeWidth={isHovered || sig.heldByDispatcher ? 1.5 : 0.9}
                    pointerEvents="none"
                  />
                  {/* Lamp */}
                  <circle cx={0} cy={0} r={r - 1.2} fill={lampColor} pointerEvents="none" />
                  {/* Subtle mast tick for starter/home clarity */}
                  {sig.kind === 'HOME' && (
                    <line
                      x1={0}
                      y1={housingH / 2}
                      x2={0}
                      y2={housingH / 2 + 3.5}
                      stroke="#64748B"
                      strokeWidth={1.2}
                      pointerEvents="none"
                    />
                  )}
                  {/* Held 'H' Marker */}
                  {sig.heldByDispatcher && (
                    <g pointerEvents="none">
                      <rect
                        x={6}
                        y={-9}
                        width={9.5}
                        height={9.5}
                        rx={1.5}
                        fill="#DC2626"
                        stroke="#FEE2E2"
                        strokeWidth={0.5}
                      />
                      <text
                        x={10.75}
                        y={-1.5}
                        textAnchor="middle"
                        fontSize={7.5}
                        fontWeight={800}
                        fill="#FFFFFF"
                      >
                        H
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>

          {/* Layer 7: Annotations */}
          {layout.annotations && (
            <g className="atos-il-annotations" pointerEvents="none">
              {layout.annotations.map((note, idx) => (
                <text
                  key={`${note.text}-${idx}`}
                  x={note.x}
                  y={note.y}
                  fontSize={10.5}
                  fontWeight={700}
                  fill={note.color ?? '#94A3B8'}
                  stroke="#0B1016"
                  strokeWidth={3}
                  paintOrder="stroke"
                >
                  {note.text}
                </text>
              ))}
            </g>
          )}
        </svg>
      </div>

      {/* Platform / Train Quick Action Bar */}
      <div
        className="atos-il-action-bar"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          backgroundColor: '#0F161F',
          border: '1px solid #1E293B',
          borderRadius: 4,
          padding: '6px 10px',
          fontSize: 11,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <span style={{ color: '#94A3B8', fontWeight: 600 }}>選択番線:</span>
          {activePlatform ? (
            <>
              <span style={{ color: '#F8FAFC', fontWeight: 700 }}>{activePlatform.label}</span>
              <span style={{ color: '#64748B' }}>({activePlatform.lengthM}m)</span>
              {activePlatformTrains.length > 0 ? (
                <span style={{ color: '#FBBF24', fontWeight: 600 }}>
                  在線: {activePlatformTrains.map((t) => t.trainNumber).join(', ')}
                </span>
              ) : (
                <span style={{ color: '#4ADE80' }}>空線</span>
              )}
            </>
          ) : (
            <span style={{ color: '#64748B' }}>配線図上の番線をクリックして選択</span>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          {activePlatform &&
            (() => {
              const canChangePlatform = Boolean(
                selectedTrain &&
                  selectedTrain.state !== 'FINISHED' &&
                  selectedTrain.state !== 'CANCELLED' &&
                  selectedTrain.currentStationId !== stationId &&
                  !isJunctionStation &&
                  platformSupportsLineDir(
                    activePlatform,
                    selectedTrain.lineId,
                    selectedTrain.direction,
                    'ENTRY',
                  ),
              );
              const disableReason = !selectedTrain
                ? '先に列車を選択してください'
                : isJunctionStation
                  ? '信号場では着発番線変更はできません'
                  : selectedTrain.currentStationId === stationId
                    ? '現在停車中の駅は番線変更できません'
                    : 'この番線は選択列車の路線・方向に対応していません';
              return (
                <button
                  type="button"
                  className="atos-il-action-btn"
                  disabled={!canChangePlatform}
                  title={canChangePlatform ? '前方駅の着発番線を変更' : disableReason}
                  onClick={() => {
                    if (!selectedTrain || !canChangePlatform) return;
                    onDispatch({
                      type: 'CHANGE_PLATFORM',
                      trainId: selectedTrain.id,
                      stationId,
                      platformId: activePlatform.id,
                    });
                  }}
                  style={{
                    padding: '3px 8px',
                    fontSize: 11,
                    fontWeight: 600,
                    color: canChangePlatform ? '#E0F2FE' : '#64748B',
                    backgroundColor: canChangePlatform ? '#0C4A6E' : '#151D27',
                    border: canChangePlatform ? '1px solid #38BDF8' : '1px solid #2A3646',
                    borderRadius: 3,
                    cursor: canChangePlatform ? 'pointer' : 'not-allowed',
                  }}
                >
                  {selectedTrain
                    ? `選択列車 (${selectedTrain.trainNumber}) をこの番線へ変更`
                    : '選択列車をこの番線へ変更'}
                </button>
              );
            })()}
          {(() => {
            const targetTrain = selectedTrain ?? activePlatformTrains[0] ?? null;
            if (!targetTrain) return null;
            const held = targetTrain.heldByDispatcher || targetTrain.state === 'HELD';
            const resumeBlockers = held ? getTrainFatalBlockers(targetTrain, safetyCtx) : [];
            const hasFatalBlocker = resumeBlockers.length > 0;
            return (
              <>
                {hasFatalBlocker && (
                  <span
                    className="atos-fatal-warn-banner"
                    role="alert"
                    style={{
                      padding: '2px 6px',
                      fontSize: 10,
                      borderRadius: 3,
                      lineHeight: 1.3,
                    }}
                    title={resumeBlockers[0].detail}
                  >
                    ⛔ 安全確認中・再開厳禁
                  </span>
                )}
                {held ? (
                  <SafetyActionButton
                    guardLevel={safetyGuardLevel}
                    fatalBlocker={resumeBlockers[0] ?? null}
                    remainingSec={getBlockerRemainingSec(resumeBlockers[0])}
                    onBlockedNotice={onSafetyBlockedNotice}
                    dataSafetyRole="il-resume-train"
                    prefixLabel={targetTrain.trainNumber}
                    className="atos-il-action-btn"
                    title={
                      hasFatalBlocker
                        ? `警告：${resumeBlockers[0].title}（強行再開すると重大保安事故・即業務停止）`
                        : undefined
                    }
                    onExecute={() =>
                      onDispatch({ type: 'RESUME_TRAIN', trainId: targetTrain.id })
                    }
                    style={{
                      padding: '3px 8px',
                      fontSize: 11,
                      fontWeight: 700,
                      color: hasFatalBlocker ? '#FEE2E2' : '#A7F3D0',
                      backgroundColor: hasFatalBlocker ? '#7F1D1D' : '#064E3B',
                      border: hasFatalBlocker
                        ? '1px solid #EF4444'
                        : '1px solid #34D399',
                      borderRadius: 3,
                      cursor: 'pointer',
                    }}
                  >
                    {`${targetTrain.trainNumber} 抑止解除`}
                  </SafetyActionButton>
                ) : (
                  <button
                    type="button"
                    className="atos-il-action-btn"
                    onClick={() =>
                      onDispatch({ type: 'HOLD_TRAIN', trainId: targetTrain.id })
                    }
                    style={{
                      padding: '3px 8px',
                      fontSize: 11,
                      fontWeight: 700,
                      color: '#FCA5A5',
                      backgroundColor: '#450A0A',
                      border: '1px solid #DC2626',
                      borderRadius: 3,
                      cursor: 'pointer',
                    }}
                  >
                    {`${targetTrain.trainNumber} 抑止`}
                  </button>
                )}
              </>
            );
          })()}
        </div>
      </div>

      {/* Depot Dispatch Strip (shown when station has linked depot/siding) */}
      {layout.depotLinks.length > 0 && (
        <div
          className="atos-il-depot-strip"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            backgroundColor: '#0F161F',
            border: activeDepotForPicker ? '1px solid #38BDF8' : '1px solid #1E293B',
            borderRadius: 4,
            padding: '6px 10px',
            fontSize: 11,
          }}
        >
          <span style={{ color: '#94A3B8', fontWeight: 700, whiteSpace: 'nowrap' }}>
            基地・電留線 臨時出区
          </span>
          {layout.depotLinks.map((dl) => {
            const info = depotById.get(dl.depotId);
            const spare = info?.spareCount ?? 0;
            const cooldownSec = info?.cooldownRemainingSec ?? 0;
            const isCoolingDown = cooldownSec > 0;
            const cooldownCeil = Math.ceil(cooldownSec);
            const canDispatch = spare > 0 && !isCoolingDown;
            const form = getDepotForm(dl);
            const dirs = getValidDirectionsForDepot(
              dl.depotId,
              info?.stationId ?? stationId,
              form.lineId,
            );
            const isHighlighted = activeDepotPickerId === dl.depotId;
            return (
              <div
                key={dl.depotId}
                className="atos-il-depot-ctrl"
                style={{
                  display: 'inline-flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: 6,
                  padding: '3px 7px',
                  borderRadius: 4,
                  backgroundColor: isHighlighted ? '#132234' : '#0B1016',
                  border: isHighlighted
                    ? '1px solid #38BDF8'
                    : isCoolingDown
                      ? '1px solid #F59E0B'
                      : '1px solid #263344',
                }}
              >
                <span style={{ color: '#E2E8F0', fontWeight: 600 }}>{dl.label}</span>
                <span
                  style={{
                    color: isCoolingDown ? '#F59E0B' : spare > 0 ? '#34D399' : '#64748B',
                    fontWeight: 700,
                  }}
                >
                  予備 {spare}本
                </span>
                {(info?.returningCount ?? 0) > 0 && info?.nextSpareReturnSec != null && (
                  <span
                    className="atos-depot-returning tabular"
                    title={`帰庫・再整備中 ${info.returningCount}本`}
                  >
                    復帰あと{Math.max(1, Math.ceil(info.nextSpareReturnSec / 60))}分
                  </span>
                )}
                {dl.supportedLines.length > 1 ? (
                  <select
                    aria-label={`${dl.label} 出区路線`}
                    value={form.lineId}
                    onChange={(e) =>
                      updateDepotForm(dl, { lineId: e.target.value as LineId })
                    }
                    style={{
                      backgroundColor: '#0F161F',
                      color: '#E2E8F0',
                      border: '1px solid #334155',
                      borderRadius: 3,
                      padding: '1px 4px',
                      fontSize: 10,
                      fontFamily: 'inherit',
                    }}
                  >
                    {dl.supportedLines.map((lid) => (
                      <option key={lid} value={lid}>
                        {LINES[lid]?.shortName ?? lid}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 700,
                      padding: '1px 4px',
                      borderRadius: 2,
                      color: '#F8FAFC',
                      border: `1px solid ${getLineColor(form.lineId)}`,
                    }}
                  >
                    {LINES[form.lineId]?.shortName ?? form.lineId}
                  </span>
                )}
                <select
                  aria-label={`${dl.label} 出区方向`}
                  value={form.direction}
                  onChange={(e) =>
                    updateDepotForm(dl, { direction: e.target.value as DirectionId })
                  }
                  style={{
                    backgroundColor: '#0F161F',
                    color: '#E2E8F0',
                    border: '1px solid #334155',
                    borderRadius: 3,
                    padding: '1px 4px',
                    fontSize: 10,
                    fontFamily: 'inherit',
                  }}
                >
                  {dirs.map((d) => (
                    <option key={d} value={d}>
                      {getDirectionLabel(form.lineId, d)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!canDispatch}
                  className="atos-il-action-btn"
                  onClick={() => handleDispatchExtra(dl)}
                  style={{
                    padding: '2px 8px',
                    fontSize: 10,
                    fontWeight: 700,
                    color: isCoolingDown ? '#F59E0B' : canDispatch ? '#ECFDF5' : '#64748B',
                    backgroundColor: isCoolingDown
                      ? '#2B1D07'
                      : canDispatch
                        ? '#065F46'
                        : '#1E293B',
                    border: isCoolingDown
                      ? '1px solid #F59E0B'
                      : canDispatch
                        ? '1px solid #34D399'
                        : '1px solid #334155',
                    borderRadius: 3,
                    cursor: canDispatch ? 'pointer' : 'not-allowed',
                  }}
                >
                  {isCoolingDown ? `準備中 ${cooldownCeil}s` : '臨時出区'}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Route Setting Strip (MANUAL_SET_ROUTE / MANUAL_RELEASE_ROUTE) */}
      <div
        className="atos-il-routes"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          backgroundColor: '#0F161F',
          border: '1px solid #1E293B',
          borderRadius: 4,
          padding: '6px 10px',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 700, color: '#CBD5E1' }}>
            <span>{`進路手動設定 (${filteredRoutes.length}/${layout.routes.length})`}</span>
            <TermTip term="進路鎖錠" />
          </span>
          {layout.routes.length > 8 && (
            <div style={{ display: 'inline-flex', gap: 3 }}>
              {(
                [
                  { id: 'ALL', label: 'すべて' },
                  { id: 'HOME', label: '場内' },
                  { id: 'STARTER', label: '出発' },
                  { id: 'SPECIAL', label: '渡り・鎖錠中' },
                ] as const
              ).map((tab) => {
                const active = routeFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setRouteFilter(tab.id)}
                    style={{
                      padding: '1px 6px',
                      fontSize: 10,
                      fontWeight: active ? 700 : 500,
                      color: active ? '#F8FAFC' : '#94A3B8',
                      backgroundColor: active ? '#1E293B' : 'transparent',
                      border: active ? '1px solid #475569' : '1px solid #243040',
                      borderRadius: 3,
                      cursor: 'pointer',
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div
          className="atos-il-route-grid"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 4,
            maxHeight: 96,
            overflowY: 'auto',
          }}
        >
          {filteredRoutes.map((r) => {
            const hasConflict = r.conflictingRouteIds.some((cid) => routeById.get(cid)?.locked);
            const hasSuspended = r.blockIds.some((bid) => blocks[bid]?.suspended);
            const hasSigFail = r.blockIds.some((bid) => blocks[bid]?.signalFailed);
            const hasOccupied = r.blockIds.some(
              (bid) => (blocks[bid]?.occupiedByTrainIds.length ?? 0) > 0,
            );
            const sigHeld = Boolean(signalById.get(r.signalId)?.heldByDispatcher);
            const routeBlocker = !r.locked
              ? getRouteFatalBlockers(stationId, r.id, safetyCtx)[0] ?? null
              : null;
            const compatibleSelectedTrainId =
              selectedTrain &&
              selectedTrain.state !== 'FINISHED' &&
              selectedTrain.state !== 'CANCELLED' &&
              r.lineIds.includes(selectedTrain.lineId)
                ? selectedTrain.id
                : undefined;

            let statusText = '開通可';
            let statusColor = '#94A3B8';
            let bg = '#131B24';
            let border = '#2A3646';
            if (r.locked) {
              statusText = '鎖錠中';
              statusColor = '#6EE7B7';
              bg = '#073125';
              border = '#34D399';
            } else if (routeBlocker) {
              statusText = '安全確認未完了';
              statusColor = '#FEE2E2';
              bg = '#450A0A';
              border = '#EF4444';
            } else if (hasSuspended) {
              statusText = '見合';
              statusColor = '#FCA5A5';
              bg = '#2E1114';
              border = '#991B1B';
            } else if (hasSigFail) {
              statusText = '信号故障';
              statusColor = '#FCD34D';
              bg = '#2B1F0A';
              border = '#D97706';
            } else if (sigHeld) {
              statusText = '抑止';
              statusColor = '#FCA5A5';
              bg = '#2E1114';
              border = '#991B1B';
            } else if (hasConflict) {
              statusText = '支障';
              statusColor = '#FCD34D';
              bg = '#2B1F0A';
              border = '#92400E';
            } else if (hasOccupied) {
              statusText = '在線';
              statusColor = '#FBBF24';
              bg = '#241B0B';
              border = '#78350F';
            }

            if (routeBlocker) {
              return (
                <SafetyActionButton
                  key={r.id}
                  guardLevel={safetyGuardLevel}
                  fatalBlocker={routeBlocker}
                  remainingSec={getBlockerRemainingSec(routeBlocker)}
                  onBlockedNotice={onSafetyBlockedNotice}
                  dataSafetyRole="il-manual-route"
                  prefixLabel={r.label}
                  className="atos-il-route-btn atos-il-route-btn--hazard"
                  title={`${r.label} (${r.id}) | ⛔ ${routeBlocker.title}`}
                  onExecute={() =>
                    onDispatch({
                      type: 'MANUAL_SET_ROUTE',
                      stationId,
                      routeId: r.id,
                      trainId: compatibleSelectedTrainId,
                    })
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '2px 7px',
                    fontSize: 10,
                    color: '#FEE2E2',
                    backgroundColor: bg,
                    border: `1px solid ${border}`,
                    borderLeftWidth: 3,
                    borderLeftColor: '#EF4444',
                    borderRadius: 3,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {r.label} {statusText}
                </SafetyActionButton>
              );
            }

            return (
              <button
                key={r.id}
                type="button"
                className={`atos-il-route-btn${r.locked ? ' atos-il-route-btn--locked' : ''}`}
                title={`${r.label} (${r.id}) | ${statusText}${
                  r.locked
                    ? ' | クリックで手動解錠'
                    : compatibleSelectedTrainId
                      ? ` | 対象: ${selectedTrain?.trainNumber ?? compatibleSelectedTrainId}`
                      : ''
                }`}
                onClick={() => {
                  if (r.locked) {
                    onDispatch({
                      type: 'MANUAL_RELEASE_ROUTE',
                      stationId,
                      routeId: r.id,
                    });
                    return;
                  }
                  onDispatch({
                    type: 'MANUAL_SET_ROUTE',
                    stationId,
                    routeId: r.id,
                    trainId: compatibleSelectedTrainId,
                  });
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '2px 7px',
                  fontSize: 10,
                  color: '#E2E8F0',
                  backgroundColor: bg,
                  border: `1px solid ${border}`,
                  borderLeftWidth: 3,
                  borderLeftColor: getLineColor(r.lineIds[0]),
                  borderRadius: 3,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                <span>{r.label}</span>
                {r.isDiamondCrossing && (
                  <span style={{ color: '#FCD34D', fontSize: 9, fontWeight: 700 }}>交差</span>
                )}
                <span style={{ color: statusColor, fontSize: 9.5, fontWeight: 700 }}>
                  {statusText}
                </span>
              </button>
            );
          })}
          {filteredRoutes.length === 0 && (
            <span style={{ fontSize: 10, color: '#64748B' }}>該当進路なし</span>
          )}
        </div>
      </div>

      {/* Compact Legend Bar */}
      <div
        className="atos-il-legend"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '6px 14px',
          padding: '4px 8px',
          backgroundColor: '#090D12',
          border: '1px solid #1E293B',
          borderRadius: 4,
          fontSize: 10,
          color: '#94A3B8',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ width: 14, height: 3, backgroundColor: '#334155', display: 'inline-block' }} />
          空線
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ width: 14, height: 3.5, backgroundColor: '#34D399', display: 'inline-block' }} />
          進路鎖錠
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ width: 14, height: 4, backgroundColor: '#F59E0B', display: 'inline-block' }} />
          在線
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ width: 14, height: 4, backgroundColor: '#EF4444', display: 'inline-block' }} />
          故障
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 0,
              borderTop: '3px dashed #DC2626',
              display: 'inline-block',
            }}
          />
          見合
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span
            style={{
              width: 14,
              height: 0,
              borderTop: '3px dashed #D97706',
              display: 'inline-block',
            }}
          />
          信号故障
        </span>
        <span style={{ color: '#334155' }}>|</span>
        {(['R', 'YY', 'Y', 'YG', 'G'] as SignalAspect[]).map((asp) => (
          <span key={asp} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                backgroundColor: SIGNAL_ASPECT_COLORS[asp],
                display: 'inline-block',
              }}
            />
            <span>{`${asp}:${SIGNAL_ASPECT_LABELS[asp]}`}</span>
          </span>
        ))}
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 11,
              height: 11,
              fontSize: 8,
              fontWeight: 800,
              borderRadius: 2,
              backgroundColor: '#DC2626',
              color: '#FFFFFF',
            }}
          >
            H
          </span>
          手動抑止
        </span>
      </div>
    </section>
  );
}

export default InterlockingView;
