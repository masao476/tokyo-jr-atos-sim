/**
 * TOKYO ATOS-23 — Interactive Network Map & Line-Strip Monitor Component
 * (src/components/NetworkMapView.tsx)
 *
 * Hosts a high-DPI 60fps Canvas 2D renderer reading directly from `getFrame()`
 * inside a `requestAnimationFrame` loop with zero per-frame React re-renders.
 * Uses `atos-map-*` CSS class names paired with minimal inline layout fallbacks
 * so the viewport never collapses to 0px regardless of external stylesheet load order.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LINE_ORDER, LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import { getValidDirectionsForDepot } from '../sim/dispatch';
import { platformSupportsLineDir } from '../sim/interlocking';
import {
  getSectionFatalBlockers,
  getStationFatalBlockers,
  getTrainFatalBlockers,
  type SafetyEvalContext,
} from '../sim/safety';
import { formatSignalIndication } from '../sim/signaling';
import type {
  BlockSection,
  DepotSnapshotEntry,
  DispatchCommand,
  LineId,
  LiveRenderFrame,
  SafetyGuardLevel,
  SectionKeyEntry,
  SelectionState,
  SignalAspect,
  TrackNetwork,
  TrainState,
  TrainType,
} from '../sim/types';
import {
  getLineStripMetrics,
  getLineStripStationX,
  renderLineStripMonitor,
} from '../render/lineStripCanvas';
import {
  ASPECT_COLORS,
  type CameraState,
  fitCameraToViewport,
  type HitTestResult,
  hitTestNetwork,
  renderNetworkMap,
  screenToWorld,
  WORLD_HEIGHT,
  WORLD_WIDTH,
} from '../render/networkCanvas';
import SafetyActionButton from './SafetyActionButton';

// ============================================================================
// 1. Exported Props
// ============================================================================

export interface NetworkMapViewProps {
  getFrame: () => LiveRenderFrame;
  sectionKeys: SectionKeyEntry[];
  selectedLineId: LineId | 'ALL';
  onSelectLine: (lineId: LineId | 'ALL') => void;
  viewMode: 'NETWORK' | 'LINE_STRIP';
  onViewModeChange: (mode: 'NETWORK' | 'LINE_STRIP') => void;
  selection: SelectionState;
  onSelect: (sel: SelectionState) => void;
  focusTarget?: { kind: 'STATION' | 'TRAIN'; id: string; nonce: number } | null;
  hideModeToggle?: boolean;
  onDispatch?: (cmd: DispatchCommand) => void;
  onOpenInterlocking?: (stationId: string) => void;
  depots?: DepotSnapshotEntry[];
  network?: TrackNetwork;
  safetyGuardLevel?: SafetyGuardLevel;
  onSafetyBlockedNotice?: (msg: string) => void;
}

// ============================================================================
// 2. Formatting Helpers for Tooltip
// ============================================================================

const ASPECT_LABELS: Record<SignalAspect, string> = {
  G: '進行(G)',
  YG: '減速(YG)',
  Y: '注意(Y)',
  YY: '警戒(YY)',
  R: '停止(R)',
};

function formatTrainTypeJa(type: TrainType): string {
  switch (type) {
    case 'LOCAL':
      return '各駅停車';
    case 'RAPID':
      return '快速';
    case 'SPECIAL_RAPID':
      return '特別快速';
    case 'COMMUTER_RAPID':
      return '通勤快速';
    case 'LIMITED_EXPRESS':
      return '特急';
    case 'OUT_OF_SERVICE':
      return '回送';
    default:
      return type;
  }
}

function formatTrainStateJa(t: TrainState): string {
  if (t.state === 'FAULTED') return '車両故障';
  if (t.state === 'HELD' || t.heldByDispatcher) return '抑止中';
  if (t.state === 'WAITING_SIGNAL') return '信号待ち';
  if (t.state === 'STOPPED_STATION') return '停車中';
  if (t.state === 'TURNBACK') return '折返中';
  if (t.state === 'RUNNING') return '走行中';
  return t.state;
}

function contrastTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#F8FAFC';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 158 ? '#0B1016' : '#F8FAFC';
}

function hitKeyOf(hit: HitTestResult): string {
  if (!hit) return '';
  if (hit.kind === 'TRAIN') return `T:${hit.train.id}`;
  if (hit.kind === 'STATION') return `S:${hit.stationId}`;
  return `C:${hit.sectionKey}`;
}

function worstAspect(blocks: BlockSection[]): SignalAspect {
  const rank: Record<SignalAspect, number> = { G: 0, YG: 1, Y: 2, YY: 3, R: 4 };
  let worst: SignalAspect = 'G';
  for (const b of blocks) {
    if (rank[b.aspect] > rank[worst]) worst = b.aspect;
  }
  return worst;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function formatDurationMmSs(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const mm = Math.floor(total / 60);
  const ss = total % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function isUnconfirmedSafetyIncident(inc: {
  active: boolean;
  resolved: boolean;
  requiresSafetyClearance?: boolean;
  safetyCleared?: boolean;
  protectionRadioActive?: boolean;
}): boolean {
  if (!inc.active || inc.resolved) return false;
  return Boolean(
    (inc.requiresSafetyClearance && !inc.safetyCleared) || inc.protectionRadioActive,
  );
}

interface TooltipDescriptor {
  kind: 'TRAIN' | 'STATION' | 'SECTION';
  lineColor: string;
  badge: string;
  title: string;
  subtitle?: string;
  rows: Array<{
    label: string;
    value: string;
    tone?: 'normal' | 'warn' | 'danger' | 'ok';
    amberRow?: boolean;
  }>;
  safetyDangerWarning?: string;
  warning?: string;
  missionWarning?: string;
  missionStatus?: 'ACTIVE' | 'MANUAL_TRACKING';
}

function buildTooltipDescriptor(
  hit: HitTestResult,
  frame: LiveRenderFrame,
): TooltipDescriptor | null {
  if (!hit) return null;

  if (hit.kind === 'TRAIN') {
    // Read latest live state from frame
    const tr = frame.trains.find((t) => t.id === hit.train.id) ?? hit.train;
    const line = LINES[tr.lineId];
    const delayMin = Math.floor(tr.delaySec / 60);
    const delayStr =
      delayMin > 0
        ? `+${delayMin}分${tr.delaySec % 60 >= 15 ? ` (${tr.delaySec}秒)` : ''}`
        : '定時';
    const curStName = tr.currentStationId
      ? STATIONS[tr.currentStationId]?.nameJa ?? tr.currentStationId
      : null;
    const nextStName = tr.nextStationId
      ? STATIONS[tr.nextStationId]?.nameJa ?? tr.nextStationId
      : null;
    const inc = frame.incidents.find(
      (i) => i.active && !i.resolved && i.trainId === tr.id,
    );
    const sigInd = formatSignalIndication(tr.lineId, tr.aspect, tr.atcLimitKmh);
    const stoppedSec = tr.betweenStationStoppedSec ?? 0;

    const rows: TooltipDescriptor['rows'] = [
      {
        label: '状態',
        value: formatTrainStateJa(tr),
        tone:
          tr.state === 'FAULTED'
            ? 'danger'
            : tr.state === 'HELD' || tr.heldByDispatcher || tr.state === 'WAITING_SIGNAL'
              ? 'warn'
              : 'ok',
      },
      {
        label: '速度 / 現示',
        value: `${Math.round(tr.speedKmh)} km/h · ${sigInd.fullLabel}`,
        tone:
          tr.aspect === 'R' || sigInd.speedKmh === 0
            ? 'danger'
            : tr.aspect === 'YY' || tr.aspect === 'Y' || (sigInd.isAtc && sigInd.speedKmh < 75)
              ? 'warn'
              : 'normal',
      },
      {
        label: '遅延',
        value: delayStr,
        tone: delayMin >= 5 ? 'danger' : delayMin >= 1 ? 'warn' : 'ok',
      },
      {
        label: '現在/次駅',
        value: curStName ? `${curStName}停車${nextStName ? ` → ${nextStName}` : ''}` : `次駅 ${nextStName ?? '—'}`,
      },
    ];

    if (stoppedSec >= 60) {
      rows.push({
        label: '駅間停車',
        value: formatDurationMmSs(stoppedSec),
        tone: 'warn',
        amberRow: true,
      });
    }

    return {
      kind: 'TRAIN',
      lineColor: line?.color ?? '#64748B',
      badge: `${tr.lineId} ${tr.trainNumber}`,
      title: `${formatTrainTypeJa(tr.trainType)} ${tr.destinationName}行`,
      subtitle: `${tr.originName}発 / ${tr.carCount}両編成`,
      rows,
      warning: inc ? inc.title : tr.cautionMode25 ? '25km/h注意運転中' : undefined,
    };
  }

  if (hit.kind === 'STATION') {
    const st = STATIONS[hit.stationId];
    if (!st) return null;
    const lineIds = Object.keys(st.numbers) as LineId[];
    const primaryColor = lineIds.length > 0 ? LINES[lineIds[0]]?.color ?? '#64748B' : '#F2C94C';
    const isHeld = Boolean(frame.stationHeld[st.id]);
    const stationIncs = frame.incidents.filter(
      (i) => i.active && !i.resolved && (i.stationId === st.id || i.toStationId === st.id),
    );
    const inc = stationIncs.find(isUnconfirmedSafetyIncident) ?? stationIncs[0];
    const hasSafetyLock = stationIncs.some(isUnconfirmedSafetyIncident);
    const activeMission = frame.activeMissions?.find(
      (m) =>
        m.stationId === st.id &&
        (m.status === 'ACTIVE' || m.status === 'MANUAL_TRACKING'),
    );
    const crowd = frame.stationCrowds?.[st.id];
    const crowdPct = Math.round(crowd?.crowdPct ?? 0);
    const isRestricted = Boolean(crowd?.entryRestricted || crowd?.level === 'RESTRICTED');
    const crowdLabel = isRestricted
      ? '入場規制中'
      : crowd?.level === 'CRITICAL' || crowdPct >= 80
        ? '危険'
        : crowd?.level === 'BUSY' || crowdPct >= 55
          ? '混雑'
          : '正常';
    const crowdTone: 'normal' | 'warn' | 'danger' | 'ok' =
      isRestricted || crowd?.level === 'CRITICAL' || crowdPct >= 80
        ? 'danger'
        : crowd?.level === 'BUSY' || crowdPct >= 55
          ? 'warn'
          : 'ok';

    const stoppedCount = frame.trains.filter(
      (t) =>
        t.state !== 'FINISHED' &&
        t.state !== 'CANCELLED' &&
        t.currentStationId === st.id,
    ).length;

    const rows: TooltipDescriptor['rows'] = [
      {
        label: '所属路線',
        value:
          lineIds.length > 0
            ? lineIds.map((l) => st.numbers[l] ?? l).join(' / ')
            : 'JO / JS 平面交差',
      },
      {
        label: '停車・在線',
        value: `${stoppedCount}本`,
      },
    ];

    if (!st.isJunction || (crowd && crowdPct > 0)) {
      rows.push({
        label: 'ホーム混雑度',
        value: `${crowdPct}%（${crowdLabel}）`,
        tone: crowdTone,
      });
    }

    rows.push({
      label: '駅抑止',
      value: isHeld ? '抑止発令中' : '解除',
      tone: isHeld ? 'danger' : 'ok',
    });

    return {
      kind: 'STATION',
      lineColor: primaryColor,
      badge: st.isJunction ? '信号場' : st.ward,
      title: st.nameJa,
      subtitle: st.nameEn + (st.isMajorHub ? ' · 主要連動拠点' : ''),
      rows,
      safetyDangerWarning: hasSafetyLock
        ? '⛔ 現場確認中・再開厳禁（強行再開で即業務停止）'
        : undefined,
      warning: inc ? inc.title : undefined,
      missionWarning: activeMission ? activeMission.title : undefined,
      missionStatus:
        activeMission?.status === 'ACTIVE' || activeMission?.status === 'MANUAL_TRACKING'
          ? activeMission.status
          : undefined,
    };
  }

  // SECTION
  const line = LINES[hit.lineId];
  const fromName = STATIONS[hit.fromStationId]?.nameJa ?? hit.fromStationId;
  const toName = STATIONS[hit.toStationId]?.nameJa ?? hit.toStationId;
  const segBlocks = Object.values(frame.blocks).filter(
    (b) =>
      b.lineIds.includes(hit.lineId) &&
      ((b.fromStationId === hit.fromStationId && b.toStationId === hit.toStationId) ||
        (b.fromStationId === hit.toStationId && b.toStationId === hit.fromStationId)),
  );
  const suspended = segBlocks.some((b) => b.suspended);
  const signalFailed = segBlocks.some((b) => b.signalFailed);
  const minTsr = segBlocks.reduce<number | null>((acc, b) => {
    if (b.tsrSpeedKmh === null) return acc;
    return acc === null ? b.tsrSpeedKmh : Math.min(acc, b.tsrSpeedKmh);
  }, null);
  const occCount = segBlocks.reduce((acc, b) => acc + b.occupiedByTrainIds.length, 0);
  const aspect = worstAspect(segBlocks);
  const segBlockIds = new Set(segBlocks.map((b) => b.id));
  const sectionIncs = frame.incidents.filter(
    (i) =>
      i.active &&
      !i.resolved &&
      ((((i.stationId === hit.fromStationId && i.toStationId === hit.toStationId) ||
        (i.stationId === hit.toStationId && i.toStationId === hit.fromStationId)) &&
        (i.lineId === null || i.lineId === hit.lineId)) ||
        i.blockIds.some((bid) => segBlockIds.has(bid))),
  );
  const inc = sectionIncs.find(isUnconfirmedSafetyIncident) ?? sectionIncs[0];
  const hasSafetyLock = sectionIncs.some(isUnconfirmedSafetyIncident);

  return {
    kind: 'SECTION',
    lineColor: line?.color ?? '#64748B',
    badge: hit.lineId,
    title: `${fromName} 〜 ${toName}`,
    subtitle: line?.nameJa,
    rows: [
      {
        label: '閉塞数 / 在線',
        value: `${segBlocks.length}区間 / ${occCount}本`,
      },
      {
        label: '最制限現示',
        value: suspended ? '抑止（見合わせ）' : ASPECT_LABELS[aspect],
        tone: suspended || aspect === 'R' ? 'danger' : aspect === 'YY' || aspect === 'Y' ? 'warn' : 'ok',
      },
      {
        label: '速度規制',
        value: minTsr !== null ? `徐行 ${minTsr} km/h` : '通常速度',
        tone: minTsr !== null ? 'warn' : 'normal',
      },
    ],
    safetyDangerWarning: hasSafetyLock
      ? '⛔ 現場確認中・再開厳禁（強行再開で即業務停止）'
      : undefined,
    warning: inc
      ? inc.title
      : signalFailed
        ? '信号設備障害発生中'
        : undefined,
  };
}

// ============================================================================
// 3. Component
// ============================================================================

export const NetworkMapView: React.FC<NetworkMapViewProps> = ({
  getFrame,
  sectionKeys,
  selectedLineId,
  onSelectLine,
  viewMode,
  onViewModeChange,
  selection,
  onSelect,
  focusTarget,
  hideModeToggle = false,
  onDispatch,
  onOpenInterlocking,
  depots,
  network,
  safetyGuardLevel = 'APPRENTICE',
  onSafetyBlockedNotice,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tooltipElRef = useRef<HTMLDivElement | null>(null);
  const previewHighlightRef = useRef<{
    stationId?: string | null;
    depotStationId?: string | null;
    lineId?: LineId | null;
  } | null>(null);

  useEffect(() => {
    previewHighlightRef.current = null;
  }, [selection]);

  // Mutable animation & input refs (zero per-frame React re-renders!)
  const viewportRef = useRef<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 1 });
  const camRef = useRef<CameraState>({ panX: WORLD_WIDTH * 0.5, panY: WORLD_HEIGHT * 0.5, zoom: 0.5 });
  const camTargetRef = useRef<CameraState | null>(null);
  const camInitializedRef = useRef(false);

  const stripScrollRef = useRef(0);
  const stripScrollTargetRef = useRef<number | null>(null);
  const lastStripHitTestRef = useRef<(sx: number, sy: number) => HitTestResult>(() => null);

  const hoveredRef = useRef<HitTestResult>(null);
  const hoveredKeyRef = useRef('');
  const pointerPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
    origScrollX: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    origPanX: 0,
    origPanY: 0,
    origScrollX: 0,
  });

  // Latest props mirrored in refs for the RAF loop
  const propsRef = useRef({
    getFrame,
    sectionKeys,
    selectedLineId,
    viewMode,
    selection,
    onSelect,
  });
  propsRef.current = {
    getFrame,
    sectionKeys,
    selectedLineId,
    viewMode,
    selection,
    onSelect,
  };

  // Tooltip React state updated ONLY when hovered entity changes (or 250ms live refresh)
  const [tooltip, setTooltip] = useState<TooltipDescriptor | null>(null);
  const [zoomPct, setZoomPct] = useState(50);

  const activeStripLineId: LineId = useMemo(
    () => (selectedLineId === 'ALL' ? 'JY' : selectedLineId),
    [selectedLineId],
  );

  // Sync tooltip position directly on DOM element without React re-render
  const applyTooltipPosition = useCallback((sx: number, sy: number) => {
    const el = tooltipElRef.current;
    if (!el) return;
    const vw = viewportRef.current.w;
    const vh = viewportRef.current.h;
    const estW = 296;
    const estH = 228;
    const left = sx + 16 + estW > vw - 8 ? Math.max(8, sx - estW - 14) : sx + 16;
    const top = sy + 14 + estH > vh - 8 ? Math.max(8, vh - estH - 8) : sy + 14;
    el.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }, []);

  // Reset line-strip scroll when switching line
  useEffect(() => {
    stripScrollRef.current = 0;
    stripScrollTargetRef.current = null;
  }, [activeStripLineId]);

  // Smooth zoom/pan helper
  const syncZoomDisplay = useCallback(() => {
    const pct = Math.round(camRef.current.zoom * 100);
    setZoomPct((prev) => (prev === pct ? prev : pct));
  }, []);

  const handleZoomBy = useCallback(
    (factor: number) => {
      if (propsRef.current.viewMode === 'LINE_STRIP') {
        const vw = viewportRef.current.w;
        const m = getLineStripMetrics(vw, activeStripLineId);
        if (m.maxScrollX > 0) {
          const delta = factor > 1 ? 260 : -260;
          stripScrollTargetRef.current = clamp(stripScrollRef.current + delta, 0, m.maxScrollX);
        }
        return;
      }
      const cur = camTargetRef.current ?? camRef.current;
      const nextZoom = clamp(cur.zoom * factor, 0.24, 3.0);
      camTargetRef.current = { panX: cur.panX, panY: cur.panY, zoom: nextZoom };
    },
    [activeStripLineId],
  );

  const handleResetView = useCallback(() => {
    const { w, h } = viewportRef.current;
    if (propsRef.current.viewMode === 'LINE_STRIP') {
      stripScrollTargetRef.current = 0;
      return;
    }
    if (w > 0 && h > 0) {
      camTargetRef.current = fitCameraToViewport(w, h);
    }
  }, []);

  // Handle focusTarget camera pan / line-strip scroll
  useEffect(() => {
    if (!focusTarget) return;
    const frame = propsRef.current.getFrame();
    const { w, h } = viewportRef.current;
    if (w <= 0 || h <= 0) return;

    let worldX: number | null = null;
    let worldY: number | null = null;
    let stationId: string | null = null;

    if (focusTarget.kind === 'STATION') {
      const st = STATIONS[focusTarget.id];
      if (st) {
        worldX = st.x;
        worldY = st.y;
        stationId = st.id;
      }
    } else if (focusTarget.kind === 'TRAIN') {
      const tr = frame.trains.find((t) => t.id === focusTarget.id);
      if (tr) {
        worldX = tr.mapX;
        worldY = tr.mapY;
        const blk = frame.blocks[tr.currentBlockId];
        stationId = tr.currentStationId ?? blk?.fromStationId ?? null;
      }
    }

    if (propsRef.current.viewMode === 'LINE_STRIP' && stationId) {
      const xNoScroll = getLineStripStationX(w, activeStripLineId, stationId, 0);
      if (xNoScroll !== null) {
        const m = getLineStripMetrics(w, activeStripLineId);
        stripScrollTargetRef.current = clamp(xNoScroll - w * 0.5, 0, m.maxScrollX);
      }
      return;
    }

    if (worldX !== null && worldY !== null) {
      camTargetRef.current = {
        panX: worldX,
        panY: worldY,
        zoom: Math.max(camRef.current.zoom, 1.15),
      };
    }
  }, [focusTarget, activeStripLineId]);

  // ResizeObserver + high-DPI sizing
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      viewportRef.current = { w, h, dpr };
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));

      if (!camInitializedRef.current && w > 10 && h > 10) {
        camRef.current = fitCameraToViewport(w, h);
        camInitializedRef.current = true;
        syncZoomDisplay();
      }
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, [syncZoomDisplay]);

  // Periodic tooltip live refresh while hovering (4Hz, zero overhead when idle)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!hoveredRef.current) return;
      const frame = propsRef.current.getFrame();
      setTooltip(buildTooltipDescriptor(hoveredRef.current, frame));
    }, 250);
    return () => window.clearInterval(timer);
  }, []);

  // Main 60fps RAF render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) * 0.001));
      lastTs = now;

      const { w, h, dpr } = viewportRef.current;
      if (w <= 0 || h <= 0) return;

      // Smooth camera interpolation
      const target = camTargetRef.current;
      if (target) {
        const k = 1 - Math.exp(-dt * 11);
        camRef.current.panX += (target.panX - camRef.current.panX) * k;
        camRef.current.panY += (target.panY - camRef.current.panY) * k;
        camRef.current.zoom += (target.zoom - camRef.current.zoom) * k;
        if (
          Math.abs(target.panX - camRef.current.panX) < 0.3 &&
          Math.abs(target.panY - camRef.current.panY) < 0.3 &&
          Math.abs(target.zoom - camRef.current.zoom) < 0.002
        ) {
          camRef.current = { ...target };
          camTargetRef.current = null;
        }
        syncZoomDisplay();
      }

      const {
        getFrame: fnGetFrame,
        sectionKeys: secKeys,
        selectedLineId: selLine,
        viewMode: mode,
        selection: sel,
      } = propsRef.current;

      const frame = fnGetFrame();
      const animTimeSec = now * 0.001;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (mode === 'LINE_STRIP') {
        const stripLine: LineId = selLine === 'ALL' ? 'JY' : selLine;
        const m = getLineStripMetrics(w, stripLine);
        if (stripScrollTargetRef.current !== null) {
          const stTarget = clamp(stripScrollTargetRef.current, 0, m.maxScrollX);
          const k = 1 - Math.exp(-dt * 12);
          stripScrollRef.current += (stTarget - stripScrollRef.current) * k;
          if (Math.abs(stTarget - stripScrollRef.current) < 0.5) {
            stripScrollRef.current = stTarget;
            stripScrollTargetRef.current = null;
          }
        }
        stripScrollRef.current = clamp(stripScrollRef.current, 0, m.maxScrollX);

        const res = renderLineStripMonitor(
          ctx,
          w,
          h,
          frame,
          stripLine,
          sel,
          frame.stationHeld,
          frame.blocks,
          {
            scrollX: stripScrollRef.current,
            animTimeSec,
            hovered: hoveredRef.current,
          },
        );
        lastStripHitTestRef.current = res.hitTest;
      } else {
        renderNetworkMap(ctx, w, h, camRef.current, frame, {
          selectedLineId: selLine,
          selection: sel,
          hovered: hoveredRef.current,
          sectionKeys: secKeys,
          animTimeSec,
          previewHighlight: previewHighlightRef.current,
        });
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [syncZoomDisplay]);

  // Pointer & wheel interactions (attach non-passive wheel listener cleanly)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { w, h } = viewportRef.current;

      if (propsRef.current.viewMode === 'LINE_STRIP') {
        const stripLine: LineId =
          propsRef.current.selectedLineId === 'ALL' ? 'JY' : propsRef.current.selectedLineId;
        const m = getLineStripMetrics(w, stripLine);
        if (m.maxScrollX > 0) {
          stripScrollTargetRef.current = null;
          const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          stripScrollRef.current = clamp(stripScrollRef.current + delta, 0, m.maxScrollX);
        }
        return;
      }

      camTargetRef.current = null;
      const cam = camRef.current;
      const before = screenToWorld(sx, sy, cam, w, h);
      const factor = Math.exp(-e.deltaY * 0.0014);
      const nextZoom = clamp(cam.zoom * factor, 0.24, 3.0);
      cam.zoom = nextZoom;
      cam.panX = before.x - (sx - w * 0.5) / nextZoom;
      cam.panY = before.y - (sy - h * 0.5) / nextZoom;
      // Soft clamp world pan bounds
      cam.panX = clamp(cam.panX, -200, WORLD_WIDTH + 200);
      cam.panY = clamp(cam.panY, -150, WORLD_HEIGHT + 150);
      syncZoomDisplay();
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [syncZoomDisplay]);

  const performHitTest = useCallback((sx: number, sy: number): HitTestResult => {
    const { w, h } = viewportRef.current;
    if (propsRef.current.viewMode === 'LINE_STRIP') {
      return lastStripHitTestRef.current(sx, sy);
    }
    const frame = propsRef.current.getFrame();
    return hitTestNetwork(
      sx,
      sy,
      w,
      h,
      camRef.current,
      frame,
      propsRef.current.selectedLineId,
      propsRef.current.sectionKeys,
    );
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    camTargetRef.current = null;
    stripScrollTargetRef.current = null;
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      origPanX: camRef.current.panX,
      origPanY: camRef.current.panY,
      origScrollX: stripScrollRef.current,
    };
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      pointerPosRef.current = { x: sx, y: sy };

      const drag = dragRef.current;
      if (drag.active) {
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        if (Math.hypot(dx, dy) > 4) drag.moved = true;

        if (propsRef.current.viewMode === 'LINE_STRIP') {
          const stripLine: LineId =
            propsRef.current.selectedLineId === 'ALL' ? 'JY' : propsRef.current.selectedLineId;
          const m = getLineStripMetrics(viewportRef.current.w, stripLine);
          stripScrollRef.current = clamp(drag.origScrollX - dx, 0, m.maxScrollX);
        } else {
          const z = Math.max(0.05, camRef.current.zoom);
          camRef.current.panX = clamp(drag.origPanX - dx / z, -200, WORLD_WIDTH + 200);
          camRef.current.panY = clamp(drag.origPanY - dy / z, -150, WORLD_HEIGHT + 150);
        }
        e.currentTarget.style.cursor = 'grabbing';
        return;
      }

      const hit = performHitTest(sx, sy);
      hoveredRef.current = hit;
      e.currentTarget.style.cursor = hit ? 'pointer' : 'grab';

      const key = hitKeyOf(hit);
      if (key !== hoveredKeyRef.current) {
        hoveredKeyRef.current = key;
        if (hit) {
          setTooltip(buildTooltipDescriptor(hit, propsRef.current.getFrame()));
        } else {
          setTooltip(null);
        }
      }
      if (hit) {
        applyTooltipPosition(sx, sy);
      }
    },
    [applyTooltipPosition, performHitTest],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      const wasClick = drag.active && !drag.moved;
      drag.active = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }

      if (wasClick) {
        const rect = e.currentTarget.getBoundingClientRect();
        const hit = performHitTest(e.clientX - rect.left, e.clientY - rect.top);
        if (!hit) {
          propsRef.current.onSelect({ kind: 'NONE' });
        } else if (hit.kind === 'TRAIN') {
          propsRef.current.onSelect({ kind: 'TRAIN', trainId: hit.train.id });
        } else if (hit.kind === 'STATION') {
          propsRef.current.onSelect({ kind: 'STATION', stationId: hit.stationId });
        } else {
          propsRef.current.onSelect({
            kind: 'SECTION',
            sectionKey: hit.sectionKey,
            lineId: hit.lineId,
            fromStationId: hit.fromStationId,
            toStationId: hit.toStationId,
          });
        }
      }
      e.currentTarget.style.cursor = hoveredRef.current ? 'pointer' : 'grab';
    },
    [performHitTest],
  );

  const handlePointerLeave = useCallback(() => {
    dragRef.current.active = false;
    hoveredRef.current = null;
    hoveredKeyRef.current = '';
    setTooltip(null);
  }, []);

  const handleDoubleClick = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    const { w, h } = viewportRef.current;
    if (propsRef.current.viewMode === 'LINE_STRIP') {
      stripScrollTargetRef.current = 0;
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const cam = camRef.current;
    if (cam.zoom >= 1.55) {
      camTargetRef.current = fitCameraToViewport(w, h);
    } else {
      const worldPt = screenToWorld(sx, sy, cam, w, h);
      camTargetRef.current = {
        panX: worldPt.x,
        panY: worldPt.y,
        zoom: clamp(cam.zoom * 1.65, 0.24, 3.0),
      };
    }
  }, []);

  const handleSwitchMode = useCallback(
    (mode: 'NETWORK' | 'LINE_STRIP') => {
      hoveredRef.current = null;
      hoveredKeyRef.current = '';
      setTooltip(null);
      if (mode === 'LINE_STRIP' && selectedLineId === 'ALL') {
        onSelectLine('JY');
      }
      onViewModeChange(mode);
    },
    [onSelectLine, onViewModeChange, selectedLineId],
  );

  return (
    <div
      className="atos-map-root"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        minHeight: 360,
        position: 'relative',
        overflow: 'hidden',
        backgroundColor: '#0B1016',
        color: '#E2E8F0',
      }}
    >
      {/* Top Toolbar */}
      <div
        className="atos-map-toolbar"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 5,
          padding: '5px 8px',
          backgroundColor: '#0F1620',
          borderBottom: '1px solid #1E2A38',
          flexShrink: 0,
          zIndex: 4,
        }}
      >
        {/* View Mode Toggle */}
        {!hideModeToggle && (
          <div
            className="atos-map-mode-toggle"
            style={{ display: 'flex', alignItems: 'center', gap: 3, marginRight: 4 }}
          >
            <button
              type="button"
              className={`atos-map-mode-btn ${viewMode === 'NETWORK' ? 'is-active' : ''}`}
              onClick={() => handleSwitchMode('NETWORK')}
              style={{
                padding: '4px 9px',
                fontSize: 11,
                fontWeight: 700,
                borderRadius: 4,
                border: `1px solid ${viewMode === 'NETWORK' ? '#38BDF8' : '#263445'}`,
                backgroundColor: viewMode === 'NETWORK' ? '#13283B' : '#141D28',
                color: viewMode === 'NETWORK' ? '#E0F2FE' : '#94A3B8',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              全線運行盤
            </button>
            <button
              type="button"
              className={`atos-map-mode-btn ${viewMode === 'LINE_STRIP' ? 'is-active' : ''}`}
              onClick={() => handleSwitchMode('LINE_STRIP')}
              style={{
                padding: '4px 9px',
                fontSize: 11,
                fontWeight: 700,
                borderRadius: 4,
                border: `1px solid ${viewMode === 'LINE_STRIP' ? '#38BDF8' : '#263445'}`,
                backgroundColor: viewMode === 'LINE_STRIP' ? '#13283B' : '#141D28',
                color: viewMode === 'LINE_STRIP' ? '#E0F2FE' : '#94A3B8',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              路線別ATOSモニタ
            </button>
          </div>
        )}

        {/* Line Filter Pills */}
        <div
          className="atos-map-line-pills"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 3,
            flex: '1 1 0%',
            minWidth: 0,
            overflowX: 'visible',
          }}
        >
          {viewMode === 'NETWORK' && (
            <button
              type="button"
              className={`atos-map-line-pill ${selectedLineId === 'ALL' ? 'is-active' : ''}`}
              onClick={() => onSelectLine('ALL')}
              style={{
                padding: '2px 6px',
                fontSize: 10,
                fontWeight: 700,
                borderRadius: 4,
                border: `1px solid ${selectedLineId === 'ALL' ? '#E2E8F0' : '#263445'}`,
                backgroundColor: selectedLineId === 'ALL' ? '#243447' : '#121A24',
                color: selectedLineId === 'ALL' ? '#F8FAFC' : '#94A3B8',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              全線
            </button>
          )}
          {LINE_ORDER.map((id) => {
            const line = LINES[id];
            const isActive =
              viewMode === 'LINE_STRIP' ? activeStripLineId === id : selectedLineId === id;
            const badgeFg = contrastTextColor(line.color);
            return (
              <button
                key={id}
                type="button"
                className={`atos-map-line-pill ${isActive ? 'is-active' : ''}`}
                onClick={() => onSelectLine(id)}
                title={line.nameJa}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  padding: '2px 5px',
                  fontSize: 10,
                  fontWeight: 700,
                  borderRadius: 4,
                  border: `1px solid ${isActive ? line.color : '#253241'}`,
                  backgroundColor: isActive ? `${line.color}24` : '#121A24',
                  color: isActive ? '#F8FAFC' : '#B0C0D2',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                <span
                  className="atos-map-line-badge"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '1px 3px',
                    borderRadius: 3,
                    backgroundColor: line.color,
                    color: badgeFg,
                    fontSize: 9,
                    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
                    lineHeight: 1.15,
                  }}
                >
                  {id}
                </span>
                <span className="atos-map-line-label">{line.shortName}</span>
              </button>
            );
          })}
        </div>

        {/* Zoom / Scroll Controls */}
        <div
          className="atos-map-zoom-controls"
          style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
        >
          <button
            type="button"
            className="atos-map-ctrl-btn"
            onClick={() => handleZoomBy(viewMode === 'LINE_STRIP' ? 0.8 : 1 / 1.25)}
            title={viewMode === 'LINE_STRIP' ? '左へスクロール' : '縮小'}
            style={{
              padding: '3px 8px',
              fontSize: 12,
              fontWeight: 700,
              borderRadius: 4,
              border: '1px solid #263445',
              backgroundColor: '#141D28',
              color: '#CBD5E1',
              cursor: 'pointer',
            }}
          >
            {viewMode === 'LINE_STRIP' ? '◀' : '−'}
          </button>
          {viewMode === 'NETWORK' && (
            <span
              className="atos-map-zoom-readout"
              style={{
                minWidth: 38,
                textAlign: 'center',
                fontSize: 10.5,
                fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
                color: '#94A3B8',
              }}
            >
              {zoomPct}%
            </span>
          )}
          <button
            type="button"
            className="atos-map-ctrl-btn"
            onClick={() => handleZoomBy(viewMode === 'LINE_STRIP' ? 1.2 : 1.25)}
            title={viewMode === 'LINE_STRIP' ? '右へスクロール' : '拡大'}
            style={{
              padding: '3px 8px',
              fontSize: 12,
              fontWeight: 700,
              borderRadius: 4,
              border: '1px solid #263445',
              backgroundColor: '#141D28',
              color: '#CBD5E1',
              cursor: 'pointer',
            }}
          >
            {viewMode === 'LINE_STRIP' ? '▶' : '＋'}
          </button>
          <button
            type="button"
            className="atos-map-ctrl-btn"
            onClick={handleResetView}
            style={{
              padding: '3px 8px',
              fontSize: 10.5,
              fontWeight: 700,
              borderRadius: 4,
              border: '1px solid #263445',
              backgroundColor: '#141D28',
              color: '#CBD5E1',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {viewMode === 'LINE_STRIP' ? '先頭' : '全体表示'}
          </button>
        </div>
      </div>

      {/* Canvas Stage */}
      <div
        ref={containerRef}
        className="atos-map-stage"
        style={{
          flex: '1 1 auto',
          position: 'relative',
          width: '100%',
          minHeight: 280,
          overflow: 'hidden',
        }}
      >
        <canvas
          ref={canvasRef}
          className="atos-map-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onDoubleClick={handleDoubleClick}
          style={{
            display: 'block',
            width: '100%',
            height: '100%',
            cursor: 'grab',
            touchAction: 'none',
          }}
        />

        {/* Direct Mini Action Bar (top-left — clear of legend, mission cards & nav bar) */}
        {viewMode === 'NETWORK' &&
          selection.kind !== 'NONE' &&
          onDispatch &&
          (() => {
            const liveFrame = getFrame();
            const trainsById: Record<string, TrainState> = {};
            for (const t of liveFrame.trains) trainsById[t.id] = t;
            const evalNetwork: TrackNetwork = network ?? {
              blocks: liveFrame.blocks,
              blockOrder: Object.keys(liveFrame.blocks),
              corridorBlocks: {},
              stationLayouts: {},
              depots: {} as TrackNetwork['depots'],
              junctionPriority: {},
              sectionKeys,
            };
            const safetyCtx: SafetyEvalContext = {
              network: evalNetwork,
              trainsById,
              incidents: liveFrame.incidents,
              weather: liveFrame.weather,
            };
            const getRemSec = (blocker: { incidentId?: string } | null | undefined): number | null => {
              if (!blocker?.incidentId) return null;
              const inc = liveFrame.incidents.find(
                (i) => i.id === blocker.incidentId && i.active && !i.resolved,
              );
              return inc ? inc.remainingSec : null;
            };

            if (selection.kind === 'TRAIN') {
              const tr = trainsById[selection.trainId];
              if (!tr || tr.state === 'FINISHED' || tr.state === 'CANCELLED') return null;
              const line = LINES[tr.lineId];
              const isHeld = tr.state === 'HELD' || tr.heldByDispatcher;
              const blockers = getTrainFatalBlockers(tr, safetyCtx);
              const firstBlocker = blockers[0] ?? null;
              const remSec = getRemSec(firstBlocker);

              // Nearest valid forward turnback hub (never already-departed stations or non-loop index 0)
              const startIdx = tr.currentStationId
                ? Math.max(0, tr.routeStationIndex)
                : Math.max(0, tr.routeStationIndex + 1);
              let nearestTurn: { id: string; name: string } | null = null;
              for (let i = startIdx; i < tr.routeStations.length; i += 1) {
                if (i === 0 && !line?.isLoop) continue;
                const sid = tr.routeStations[i];
                const st = STATIONS[sid];
                if (!st || st.isJunction) continue;
                const layout = evalNetwork.stationLayouts[sid];
                const canTurn =
                  st.canTurnbackLines.includes(tr.lineId) ||
                  Boolean(
                    layout?.platforms.some(
                      (p) =>
                        p.isTurnback &&
                        platformSupportsLineDir(p, tr.lineId, tr.direction, 'ENTRY'),
                    ),
                  );
                if (canTurn) {
                  nearestTurn = { id: sid, name: st.nameJa };
                  break;
                }
              }

              const ilStationId = tr.currentStationId ?? tr.nextStationId ?? 'tokyo';

              return (
                <div className="atos-map-minibar" role="toolbar" aria-label="列車クイック操作">
                  <span className="atos-map-minibar-title">
                    <span
                      className="atos-line-code"
                      style={{
                        backgroundColor: line?.color ?? '#475569',
                        color: contrastTextColor(line?.color ?? '#475569'),
                      }}
                    >
                      {tr.lineId}
                    </span>
                    <span className="tabular">{tr.trainNumber}</span>
                  </span>
                  {isHeld ? (
                    <>
                      <SafetyActionButton
                        guardLevel={safetyGuardLevel}
                        fatalBlocker={firstBlocker}
                        remainingSec={remSec}
                        onBlockedNotice={onSafetyBlockedNotice}
                        dataSafetyRole="minibar-resume-train"
                        className="atos-map-minibar-btn is-ok"
                        onExecute={() => onDispatch({ type: 'RESUME_TRAIN', trainId: tr.id })}
                      >
                        再開
                      </SafetyActionButton>
                      <SafetyActionButton
                        guardLevel={safetyGuardLevel}
                        fatalBlocker={firstBlocker}
                        remainingSec={remSec}
                        onBlockedNotice={onSafetyBlockedNotice}
                        dataSafetyRole="minibar-resume-train-25"
                        className="atos-map-minibar-btn"
                        onExecute={() =>
                          onDispatch({ type: 'RESUME_TRAIN', trainId: tr.id, caution25: true })
                        }
                      >
                        25km再開
                      </SafetyActionButton>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="atos-map-minibar-btn is-warn"
                      onClick={() => onDispatch({ type: 'HOLD_TRAIN', trainId: tr.id })}
                    >
                      抑止
                    </button>
                  )}
                  {nearestTurn && (
                    <button
                      type="button"
                      className="atos-map-minibar-btn is-accent"
                      title={`${nearestTurn.name}駅で途中打切り＆自動折返しを手配`}
                      onMouseEnter={() => {
                        previewHighlightRef.current = {
                          stationId: nearestTurn!.id,
                          lineId: tr.lineId,
                        };
                      }}
                      onMouseLeave={() => {
                        previewHighlightRef.current = null;
                      }}
                      onClick={() =>
                        onDispatch({
                          type: 'SHORT_TURN',
                          trainId: tr.id,
                          turnStationId: nearestTurn!.id,
                          autoTurnback: true,
                        })
                      }
                    >
                      次折返: {nearestTurn.name}
                    </button>
                  )}
                  {onOpenInterlocking && (
                    <button
                      type="button"
                      className="atos-map-minibar-btn"
                      onClick={() => onOpenInterlocking(ilStationId)}
                    >
                      連動盤
                    </button>
                  )}
                </div>
              );
            }

            if (selection.kind === 'STATION') {
              const st = STATIONS[selection.stationId];
              if (!st) return null;
              const isHeld = Boolean(liveFrame.stationHeld[st.id]);
              const crowd = liveFrame.stationCrowds[st.id];
              const crowdPct = crowd ? Math.round(crowd.crowdPct) : 0;
              const stBlockers = getStationFatalBlockers(st.id, undefined, undefined, safetyCtx);
              const firstBlocker = stBlockers[0] ?? null;
              const remSec = getRemSec(firstBlocker);

              // Find nearest ready depot serving one of this station's lines
              const servingLines = LINE_ORDER.filter(
                (lid) => LINES[lid].stations.includes(st.id) || Boolean(st.numbers[lid]),
              );
              let readyDepot: DepotSnapshotEntry | null = null;
              let readyLineId: LineId | null = null;
              if (depots && depots.length > 0 && servingLines.length > 0) {
                let bestDist = Infinity;
                for (const d of depots) {
                  if (d.spareCount <= 0 || (d.cooldownRemainingSec ?? 0) > 0) continue;
                  const matchLine = servingLines.find((lid) => d.supportedLines.includes(lid));
                  if (!matchLine) continue;
                  const ds = STATIONS[d.stationId];
                  const dist = ds ? Math.hypot(ds.x - st.x, ds.y - st.y) : Infinity;
                  if (dist < bestDist) {
                    bestDist = dist;
                    readyDepot = d;
                    readyLineId = matchLine;
                  }
                }
              }

              return (
                <div className="atos-map-minibar" role="toolbar" aria-label="駅クイック操作">
                  <span className="atos-map-minibar-title">
                    <span>{st.nameJa}</span>
                    {crowd && (
                      <span
                        className="atos-map-minibar-crowd tabular"
                        style={{
                          color:
                            crowd.entryRestricted || crowdPct >= 80
                              ? '#FCA5A5'
                              : crowdPct >= 55
                                ? '#FDE68A'
                                : '#6EE7B7',
                        }}
                      >
                        混雑{crowdPct}%
                      </span>
                    )}
                  </span>
                  {isHeld ? (
                    <SafetyActionButton
                      guardLevel={safetyGuardLevel}
                      fatalBlocker={firstBlocker}
                      remainingSec={remSec}
                      onBlockedNotice={onSafetyBlockedNotice}
                      dataSafetyRole="minibar-resume-station"
                      className="atos-map-minibar-btn is-ok"
                      onExecute={() => onDispatch({ type: 'RESUME_STATION', stationId: st.id })}
                    >
                      抑止解除
                    </SafetyActionButton>
                  ) : (
                    <button
                      type="button"
                      className="atos-map-minibar-btn is-warn"
                      onClick={() => onDispatch({ type: 'HOLD_STATION', stationId: st.id })}
                    >
                      駅抑止
                    </button>
                  )}
                  {readyDepot && readyLineId && (
                    <button
                      type="button"
                      className="atos-map-minibar-btn is-accent"
                      title={`${readyDepot.nameJa}から ${LINES[readyLineId].shortName} 臨時列車を出区`}
                      onMouseEnter={() => {
                        previewHighlightRef.current = {
                          depotStationId: readyDepot!.stationId,
                          lineId: readyLineId!,
                        };
                      }}
                      onMouseLeave={() => {
                        previewHighlightRef.current = null;
                      }}
                      onClick={() => {
                        const validDirs = getValidDirectionsForDepot(
                          readyDepot!.id,
                          readyDepot!.stationId,
                          readyLineId!,
                        );
                        onDispatch({
                          type: 'DISPATCH_EXTRA',
                          depotId: readyDepot!.id,
                          lineId: readyLineId!,
                          direction: validDirs[0],
                        });
                      }}
                    >
                      臨時出区
                    </button>
                  )}
                  {onOpenInterlocking && (
                    <button
                      type="button"
                      className="atos-map-minibar-btn"
                      onClick={() => onOpenInterlocking(st.id)}
                    >
                      連動盤
                    </button>
                  )}
                </div>
              );
            }

            if (selection.kind === 'SECTION') {
              const line = LINES[selection.lineId];
              const fromName = STATIONS[selection.fromStationId]?.nameJa ?? selection.fromStationId;
              const toName = STATIONS[selection.toStationId]?.nameJa ?? selection.toStationId;
              const secBlockers = getSectionFatalBlockers(
                selection.lineId,
                selection.fromStationId,
                selection.toStationId,
                undefined,
                safetyCtx,
              );
              const firstBlocker = secBlockers[0] ?? null;
              const remSec = getRemSec(firstBlocker);

              return (
                <div className="atos-map-minibar" role="toolbar" aria-label="区間クイック操作">
                  <span className="atos-map-minibar-title">
                    <span
                      className="atos-line-code"
                      style={{
                        backgroundColor: line?.color ?? '#475569',
                        color: contrastTextColor(line?.color ?? '#475569'),
                      }}
                    >
                      {selection.lineId}
                    </span>
                    <span>
                      {fromName}〜{toName}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="atos-map-minibar-btn is-warn"
                    onClick={() =>
                      onDispatch({
                        type: 'SET_TSR',
                        lineId: selection.lineId,
                        fromStationId: selection.fromStationId,
                        toStationId: selection.toStationId,
                        speedKmh: 45,
                        reason: '45km/h 徐行手配',
                      })
                    }
                  >
                    45km徐行
                  </button>
                  <button
                    type="button"
                    className="atos-map-minibar-btn is-danger"
                    onClick={() =>
                      onDispatch({
                        type: 'SUSPEND_SECTION',
                        lineId: selection.lineId,
                        fromStationId: selection.fromStationId,
                        toStationId: selection.toStationId,
                        reason: '指令による区間抑止',
                      })
                    }
                  >
                    見合わせ
                  </button>
                  <SafetyActionButton
                    guardLevel={safetyGuardLevel}
                    fatalBlocker={firstBlocker}
                    remainingSec={remSec}
                    onBlockedNotice={onSafetyBlockedNotice}
                    dataSafetyRole="minibar-resume-section"
                    className="atos-map-minibar-btn is-ok"
                    onExecute={() =>
                      onDispatch({
                        type: 'RESUME_SECTION',
                        lineId: selection.lineId,
                        fromStationId: selection.fromStationId,
                        toStationId: selection.toStationId,
                        caution25: true,
                      })
                    }
                  >
                    区間再開(25km)
                  </SafetyActionButton>
                </div>
              );
            }

            return null;
          })()}

        {/* Compact Legend Strip (Network View Only — Line Strip has its own footer legend) */}
        {viewMode === 'NETWORK' && (
          <div
            className="atos-map-legend"
            style={{
              position: 'absolute',
              left: 10,
              bottom: 10,
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 10,
              maxWidth: 'calc(100% - 20px)',
              padding: '5px 10px',
              borderRadius: 5,
              backgroundColor: 'rgba(11, 16, 22, 0.88)',
              border: '1px solid #1E2A38',
              fontSize: 10.5,
              color: '#9FB3C8',
              pointerEvents: 'none',
              userSelect: 'none',
            }}
          >
            <span className="atos-map-legend-group" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span style={{ color: '#CBD5E1', fontWeight: 700 }}>閉塞現示</span>
              {(['G', 'YG', 'Y', 'YY', 'R'] as SignalAspect[]).map((asp) => (
                <span key={asp} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                  <span
                    className="atos-map-legend-swatch"
                    style={{
                      width: 9,
                      height: 4,
                      borderRadius: 1,
                      backgroundColor: ASPECT_COLORS[asp],
                      display: 'inline-block',
                    }}
                  />
                  <span style={{ fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 9.5 }}>{asp}</span>
                </span>
              ))}
            </span>
            <span className="atos-map-legend-group" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span style={{ color: '#CBD5E1', fontWeight: 700 }}>混雑度</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <span
                  style={{
                    width: 8,
                    height: 4,
                    borderRadius: 1,
                    backgroundColor: '#10B981',
                    display: 'inline-block',
                  }}
                />
                <span style={{ fontSize: 9.5 }}>正常</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <span
                  style={{
                    width: 8,
                    height: 4,
                    borderRadius: 1,
                    backgroundColor: '#F59E0B',
                    display: 'inline-block',
                  }}
                />
                <span style={{ fontSize: 9.5 }}>混雑</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <span
                  style={{
                    width: 8,
                    height: 4,
                    borderRadius: 1,
                    backgroundColor: '#EF4444',
                    display: 'inline-block',
                  }}
                />
                <span style={{ fontSize: 9.5 }}>危険</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <span
                  style={{
                    padding: '0 3px',
                    borderRadius: 2,
                    border: '1px solid #EF4444',
                    backgroundColor: 'rgba(127, 29, 29, 0.85)',
                    color: '#FECACA',
                    fontSize: 8.5,
                    lineHeight: '12px',
                    fontWeight: 700,
                    display: 'inline-block',
                  }}
                >
                  規制
                </span>
              </span>
            </span>
            <span className="atos-map-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', border: '2px solid #F59E0B', display: 'inline-block' }} />
              抑止
            </span>
            <span className="atos-map-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', border: '2px solid #EF4444', display: 'inline-block' }} />
              故障
            </span>
            <span className="atos-map-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 12, height: 0, borderTop: '2px dashed #F59E0B', display: 'inline-block' }} />
              徐行
            </span>
            <span className="atos-map-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 10, height: 10, borderRadius: '50%', border: '1.5px dashed #F59E0B', display: 'inline-block' }} />
              強風/要請
            </span>
            <span className="atos-map-legend-item" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 10, height: 10, borderRadius: '50%', border: '1.5px dashed #38BDF8', display: 'inline-block' }} />
              追跡
            </span>
          </div>
        )}

        {/* Hover Floating Tooltip (positioned via direct transform ref) */}
        <div
          ref={tooltipElRef}
          className={`atos-map-tooltip ${tooltip ? 'is-visible' : ''}`}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: 292,
            padding: '8px 10px',
            borderRadius: 6,
            backgroundColor: 'rgba(13, 19, 27, 0.96)',
            border: '1px solid #2C3E52',
            boxShadow: '0 8px 22px rgba(0, 0, 0, 0.45)',
            pointerEvents: 'none',
            zIndex: 8,
            opacity: tooltip ? 1 : 0,
            visibility: tooltip ? 'visible' : 'hidden',
            transition: 'opacity 90ms ease',
            fontSize: 11,
            color: '#E2E8F0',
          }}
        >
          {tooltip && (
            <>
              <div
                className="atos-map-tooltip-header"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  marginBottom: 4,
                }}
              >
                <span
                  className="atos-map-tooltip-badge"
                  style={{
                    padding: '1px 5px',
                    borderRadius: 3,
                    backgroundColor: tooltip.lineColor,
                    color: contrastTextColor(tooltip.lineColor),
                    fontSize: 9.5,
                    fontWeight: 800,
                    fontFamily: 'ui-monospace, Consolas, monospace',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {tooltip.badge}
                </span>
                <span
                  className="atos-map-tooltip-title"
                  style={{ fontWeight: 700, fontSize: 12, color: '#F8FAFC' }}
                >
                  {tooltip.title}
                </span>
              </div>
              {tooltip.subtitle && (
                <div
                  className="atos-map-tooltip-subtitle"
                  style={{ fontSize: 10, color: '#94A3B8', marginBottom: 6 }}
                >
                  {tooltip.subtitle}
                </div>
              )}
              <div
                className="atos-map-tooltip-rows"
                style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
              >
                {tooltip.rows.map((row) => (
                  <div
                    key={row.label}
                    className="atos-map-tooltip-row"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 10.5,
                    }}
                  >
                    <span style={{ color: row.amberRow ? '#FCD34D' : '#8FA3B8', fontWeight: row.amberRow ? 700 : 400 }}>
                      {row.label}
                    </span>
                    <span
                      style={{
                        fontWeight: 600,
                        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
                        color:
                          row.tone === 'danger'
                            ? '#FCA5A5'
                            : row.tone === 'warn'
                              ? '#FCD34D'
                              : row.tone === 'ok'
                                ? '#6EE7B7'
                                : '#E2E8F0',
                      }}
                    >
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>
              {tooltip.missionWarning && (
                <div
                  className="atos-map-tooltip-warning atos-map-tooltip-mission"
                  style={{
                    marginTop: 6,
                    padding: '3px 6px',
                    borderRadius: 3,
                    backgroundColor:
                      tooltip.missionStatus === 'MANUAL_TRACKING'
                        ? 'rgba(8, 47, 73, 0.65)'
                        : 'rgba(69, 26, 3, 0.65)',
                    border: `1px solid ${tooltip.missionStatus === 'MANUAL_TRACKING' ? '#38BDF8' : '#F59E0B'}`,
                    color: tooltip.missionStatus === 'MANUAL_TRACKING' ? '#BAE6FD' : '#FDE68A',
                    fontSize: 10,
                    fontWeight: 700,
                  }}
                >
                  {tooltip.missionStatus === 'MANUAL_TRACKING' ? '追跡' : '要請'}: {tooltip.missionWarning}
                </div>
              )}
              {tooltip.safetyDangerWarning && (
                <div
                  className="atos-map-tooltip-warning atos-map-tooltip-safety-lock"
                  style={{
                    marginTop: 6,
                    padding: '4px 7px',
                    borderRadius: 3,
                    backgroundColor: '#580B0E',
                    border: '1.5px solid #EF4444',
                    color: '#FEE2E2',
                    fontSize: 10,
                    fontWeight: 800,
                    lineHeight: 1.35,
                  }}
                >
                  {tooltip.safetyDangerWarning}
                </div>
              )}
              {tooltip.warning && (
                <div
                  className="atos-map-tooltip-warning"
                  style={{
                    marginTop: 6,
                    padding: '3px 6px',
                    borderRadius: 3,
                    backgroundColor: 'rgba(127, 29, 29, 0.55)',
                    border: '1px solid #EF4444',
                    color: '#FECACA',
                    fontSize: 10,
                    fontWeight: 700,
                  }}
                >
                  ⚠ {tooltip.warning}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default NetworkMapView;
