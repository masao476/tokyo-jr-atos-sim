/**
 * TOKYO ATOS-23 — Horizontal Linear Line-Strip Monitor Renderer
 * (src/render/lineStripCanvas.ts)
 *
 * Authentic JR East ATOS linear route-monitoring display for any selected line.
 * Shows both travel directions, station numbering plaques, hub indicators,
 * held-station banners, individual live block sections (aspect, occupancy,
 * suspension, TSR, signal failure), and live train blocks with trainNumber,
 * type tag, car count, speed km/h, delay badge, and held/faulted pulses.
 */

import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import { formatSignalIndication } from '../sim/signaling';
import type {
  BlockSection,
  DirectionId,
  DispatchMission,
  LineId,
  LiveRenderFrame,
  SelectionState,
  TrainState,
  TrainType,
} from '../sim/types';
import { ASPECT_COLORS, type HitTestResult } from './networkCanvas';

// ============================================================================
// 1. Exported Types & Layout Metrics Helpers
// ============================================================================

export interface LineStripRenderOptions {
  /** Horizontal scroll offset in CSS pixels (clamped to `[0, maxScrollX]`). */
  scrollX?: number;
  /** Optional real-time animation clock in seconds for pulsing warnings. */
  animTimeSec?: number;
  /** Currently hovered hit target for subtle crisp highlight. */
  hovered?: HitTestResult;
}

export interface LineStripMetrics {
  stationCount: number;
  stepX: number;
  padLeft: number;
  padRight: number;
  contentWidth: number;
  maxScrollX: number;
  fitsViewport: boolean;
}

const MIN_STEP_X = 96;
const MAX_STEP_X = 190;
const PAD_LEFT = 136;
const PAD_RIGHT = 64;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function getLineStripMetrics(viewW: number, lineId: LineId): LineStripMetrics {
  const line = LINES[lineId];
  const n = line ? line.stations.length : 1;
  const gaps = Math.max(1, n - 1);
  const padLeft = line?.isLoop ? 172 : PAD_LEFT;
  const padRight = line?.isLoop ? 86 : PAD_RIGHT;
  const availW = Math.max(200, viewW - padLeft - padRight);
  const idealStep = availW / gaps;

  // If the full line fits comfortably above MIN_STEP_X, fill viewport cleanly;
  // otherwise keep crisp MIN_STEP_X and enable horizontal scroll.
  const fitsViewport = idealStep >= MIN_STEP_X;
  const stepX = fitsViewport ? clamp(idealStep, MIN_STEP_X, MAX_STEP_X) : MIN_STEP_X;
  const contentWidth = padLeft + gaps * stepX + padRight;
  const maxScrollX = Math.max(0, contentWidth - viewW);

  return {
    stationCount: n,
    stepX,
    padLeft,
    padRight,
    contentWidth,
    maxScrollX,
    fitsViewport,
  };
}

export function getLineStripStationX(
  viewW: number,
  lineId: LineId,
  stationId: string,
  scrollX = 0,
): number | null {
  const line = LINES[lineId];
  if (!line) return null;
  const idx = line.stations.indexOf(stationId);
  if (idx < 0) return null;
  const m = getLineStripMetrics(viewW, lineId);
  const sx = clamp(scrollX, 0, m.maxScrollX);
  return m.padLeft + idx * m.stepX - sx;
}

// ============================================================================
// 2. Internal Caches & Drawing Utilities
// ============================================================================

const BLOCK_DIR_CACHE = new WeakMap<Record<string, BlockSection>, Map<string, string[]>>();

function getDirectedBlocks(
  blocks: Record<string, BlockSection>,
  lineId: LineId,
  fromId: string,
  toId: string,
): BlockSection[] {
  let index = BLOCK_DIR_CACHE.get(blocks);
  if (!index) {
    index = new Map<string, string[]>();
    const temp = new Map<string, BlockSection[]>();
    for (const blk of Object.values(blocks)) {
      if (blk.fromStationId === blk.toStationId) continue;
      for (const lid of blk.lineIds) {
        const key = `${lid}|${blk.fromStationId}|${blk.toStationId}`;
        const list = temp.get(key);
        if (list) list.push(blk);
        else temp.set(key, [blk]);
      }
    }
    for (const [key, list] of temp.entries()) {
      list.sort((a, b) => a.orderIndex - b.orderIndex);
      index.set(
        key,
        list.map((b) => b.id),
      );
    }
    BLOCK_DIR_CACHE.set(blocks, index);
  }
  const ids = index.get(`${lineId}|${fromId}|${toId}`);
  if (!ids) return [];
  const res: BlockSection[] = [];
  for (const id of ids) {
    const blk = blocks[id];
    if (blk) res.push(blk);
  }
  return res;
}

function contrastTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#F8FAFC';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 158 ? '#0B1016' : '#F8FAFC';
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function getTrainTypeMeta(type: TrainType): { short: string; bg: string; fg: string } {
  switch (type) {
    case 'LOCAL':
      return { short: '各', bg: '#263445', fg: '#CBD5E1' };
    case 'RAPID':
      return { short: '快', bg: '#1D4ED8', fg: '#EFF6FF' };
    case 'SPECIAL_RAPID':
      return { short: '特快', bg: '#C2410C', fg: '#FFF7ED' };
    case 'COMMUTER_RAPID':
      return { short: '通快', bg: '#0F766E', fg: '#F0FDFA' };
    case 'LIMITED_EXPRESS':
      return { short: '特', bg: '#B91C1C', fg: '#FEF2F2' };
    case 'OUT_OF_SERVICE':
      return { short: '回', bg: '#374151', fg: '#D1D5DB' };
    default:
      return { short: '各', bg: '#263445', fg: '#CBD5E1' };
  }
}

function isAscendingDir(dir: DirectionId, isLoop: boolean): boolean {
  return isLoop ? dir === 'CW' : dir === 'DOWN';
}

interface HitBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  result: NonNullable<HitTestResult>;
}

function resolveTrainX(
  train: TrainState,
  lineId: LineId,
  blocks: Record<string, BlockSection>,
  stationIdxMap: Map<string, number>,
  getX: (idx: number) => number,
  stationCount: number,
  isLoop: boolean,
  stepX: number,
): number | null {
  const blk = blocks[train.currentBlockId];
  if (blk && blk.fromStationId !== blk.toStationId) {
    const fi = stationIdxMap.get(blk.fromStationId);
    const ti = stationIdxMap.get(blk.toStationId);
    if (fi !== undefined && ti !== undefined) {
      const localFrac = clamp(train.blockProgressM / Math.max(1, blk.lengthM), 0, 1);
      const t = blk.startProgress + (blk.endProgress - blk.startProgress) * localFrac;
      // Handle JY wrap segment (shinagawa <-> osaki)
      if (isLoop && Math.abs(ti - fi) > 1) {
        if (fi === stationCount - 1 && ti === 0) {
          return getX(fi) + stepX * 0.45 * t;
        }
        if (fi === 0 && ti === stationCount - 1) {
          return getX(0) - stepX * 0.45 * t;
        }
      }
      return getX(fi) + (getX(ti) - getX(fi)) * t;
    }
  }
  const stId = blk?.fromStationId ?? train.currentStationId;
  if (stId) {
    const idx = stationIdxMap.get(stId);
    if (idx !== undefined) {
      return getX(idx);
    }
  }
  return null;
}

// ============================================================================
// 3. Main Line-Strip Monitor Render Entrypoint
// ============================================================================

export function renderLineStripMonitor(
  ctx: CanvasRenderingContext2D,
  viewW: number,
  viewH: number,
  frame: LiveRenderFrame,
  lineId: LineId,
  selection: SelectionState,
  stationHeld: Record<string, boolean>,
  trackBlocks: Record<string, BlockSection>,
  options?: LineStripRenderOptions,
): { hitTest: (sx: number, sy: number) => HitTestResult } {
  const emptyHit = { hitTest: () => null };
  if (viewW <= 0 || viewH <= 0) return emptyHit;

  const line = LINES[lineId];
  if (!line) return emptyHit;

  const blocks = Object.keys(frame.blocks).length > 0 ? frame.blocks : trackBlocks;
  const animTimeSec = options?.animTimeSec ?? frame.simTimeSec;
  const hovered = options?.hovered ?? null;
  const pulse = 0.5 + 0.5 * Math.sin(animTimeSec * 5.6);

  const metrics = getLineStripMetrics(viewW, lineId);
  const scrollX = clamp(options?.scrollX ?? 0, 0, metrics.maxScrollX);
  const stations = line.stations;
  const n = stations.length;
  const isLoop = Boolean(line.isLoop);
  const isAtcLine = line.signalSystem === 'D-ATC' || line.signalSystem === 'CS-ATC';

  const stationIdxMap = new Map<string, number>();
  for (let i = 0; i < n; i += 1) stationIdxMap.set(stations[i], i);

  const getStationX = (idx: number): number => metrics.padLeft + idx * metrics.stepX - scrollX;

  // Vertical layout geometry (scales cleanly for short or tall panes)
  const headerH = 44;
  const footerH = 26;
  const bodyTop = headerH;
  const bodyH = Math.max(220, viewH - headerH - footerH);
  const midY = bodyTop + bodyH * 0.5;
  const railOffsetY = clamp(bodyH * 0.25, 58, 108);
  const upperRailY = midY - railOffsetY;
  const lowerRailY = midY + railOffsetY;
  const railBarH = 12;

  const dir0 = line.directions[0];
  const dir1 = line.directions[1];
  const upperAsc = isAscendingDir(dir0, isLoop);
  const lowerAsc = isAscendingDir(dir1, isLoop);

  const trainBoxes: HitBox[] = [];
  const stationBoxes: HitBox[] = [];
  const sectionBoxes: HitBox[] = [];

  // Active trains on this line
  const lineTrains = frame.trains.filter(
    (t) => t.lineId === lineId && t.state !== 'FINISHED' && t.state !== 'CANCELLED',
  );
  const delayedCount = lineTrains.filter((t) => t.delaySec >= 60).length;
  const heldCount = lineTrains.filter((t) => t.state === 'HELD' || t.heldByDispatcher).length;
  const faultCount = lineTrains.filter((t) => t.state === 'FAULTED').length;

  // Active missions targeting stations on this monitor
  const missionByStation = new Map<string, DispatchMission>();
  if (frame.activeMissions) {
    for (const m of frame.activeMissions) {
      if (m.status !== 'ACTIVE' && m.status !== 'MANUAL_TRACKING') continue;
      if (!m.stationId) continue;
      const prev = missionByStation.get(m.stationId);
      const rank = (x: DispatchMission) =>
        (x.status === 'ACTIVE' ? 10 : 0) +
        (x.urgency === 'CRITICAL' ? 3 : x.urgency === 'HIGH' ? 2 : 1);
      if (!prev || rank(m) > rank(prev)) {
        missionByStation.set(m.stationId, m);
      }
    }
  }
  const crowds = frame.stationCrowds;

  // Incident stations & unconfirmed safety-clearance zones on this line
  const incidentStationIds = new Set<string>();
  const unconfirmedStationIds = new Set<string>();
  const unconfirmedSectionPairs = new Set<string>();
  const unconfirmedBlockIds = new Set<string>();
  for (const inc of frame.incidents) {
    if (!inc.active || inc.resolved) continue;
    if (inc.lineId !== null && inc.lineId !== lineId) continue;
    if (inc.stationId) incidentStationIds.add(inc.stationId);
    if (inc.toStationId) incidentStationIds.add(inc.toStationId);
    if (inc.requiresSafetyClearance && !inc.safetyCleared) {
      if (inc.stationId && inc.toStationId) {
        const pairKey =
          inc.stationId < inc.toStationId
            ? `${inc.stationId}|${inc.toStationId}`
            : `${inc.toStationId}|${inc.stationId}`;
        unconfirmedSectionPairs.add(pairKey);
      } else if (inc.stationId) {
        unconfirmedStationIds.add(inc.stationId);
      }
      for (const bid of inc.blockIds) {
        unconfirmedBlockIds.add(bid);
        if (bid.startsWith('PLAT:')) {
          const stPart = bid.split(':')[1];
          if (stPart) unconfirmedStationIds.add(stPart);
        }
      }
    }
  }

  // Background fill
  ctx.save();
  ctx.fillStyle = '#0B1016';
  ctx.fillRect(0, 0, viewW, viewH);

  // Subtle horizontal rail-bed bands (authentic ATOS monitor feel)
  ctx.fillStyle = '#0E151E';
  ctx.fillRect(0, upperRailY - 58, viewW, 92);
  ctx.fillRect(0, lowerRailY - 34, viewW, 92);

  // Center station spine band
  ctx.fillStyle = '#111822';
  ctx.fillRect(0, midY - 40, viewW, 80);

  // Clip scrollable corridor area below header
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, bodyTop, viewW, bodyH);
  ctx.clip();

  // 1. Station column vertical hairlines & platform zone rectangles
  for (let i = 0; i < n; i += 1) {
    const x = getStationX(i);
    if (x < -metrics.stepX || x > viewW + metrics.stepX) continue;
    const stId = stations[i];
    const st = STATIONS[stId];
    const isHeld = Boolean(stationHeld[stId]);
    const isSelected = selection.kind === 'STATION' && selection.stationId === stId;
    const isHovered = hovered?.kind === 'STATION' && hovered.stationId === stId;
    const mission = missionByStation.get(stId);
    const isMissionActive = mission?.status === 'ACTIVE';

    // Subtle column guide connecting upper & lower platform slots
    ctx.fillStyle = isHeld
      ? 'rgba(239, 68, 68, 0.08)'
      : isSelected
        ? 'rgba(56, 189, 248, 0.10)'
        : isMissionActive
          ? `rgba(245, 158, 11, ${(0.05 + pulse * 0.05).toFixed(3)})`
          : mission
            ? 'rgba(56, 189, 248, 0.05)'
            : isHovered
              ? 'rgba(248, 250, 252, 0.05)'
              : st?.isMajorHub
                ? 'rgba(148, 163, 184, 0.05)'
                : 'rgba(148, 163, 184, 0.02)';
    ctx.fillRect(x - 16, upperRailY - 12, 32, lowerRailY - upperRailY + 24);

    // Subtle vertical divider line
    ctx.strokeStyle = isHeld
      ? 'rgba(239, 68, 68, 0.45)'
      : isSelected
        ? 'rgba(56, 189, 248, 0.55)'
        : isMissionActive
          ? `rgba(245, 158, 11, ${(0.42 + pulse * 0.35).toFixed(3)})`
          : mission
            ? 'rgba(56, 189, 248, 0.4)'
            : '#1E2A38';
    ctx.lineWidth = isSelected || isHeld || mission ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(x, upperRailY - 10);
    ctx.lineTo(x, lowerRailY + 10);
    ctx.stroke();
  }

  // 2. Inter-station live block segments for BOTH rails
  const renderRailSegments = (
    dir: DirectionId,
    railY: number,
    isAsc: boolean,
  ): void => {
    for (let i = 0; i < n - 1; i += 1) {
      const xLeft = getStationX(i);
      const xRight = getStationX(i + 1);
      if (xRight < -20 || xLeft > viewW + 20) continue;

      const a = stations[i];
      const b = stations[i + 1];
      const fromId = isAsc ? a : b;
      const toId = isAsc ? b : a;
      const chain = getDirectedBlocks(blocks, lineId, fromId, toId);

      // Register section hit box
      const isSelectedSec =
        selection.kind === 'SECTION' &&
        selection.lineId === lineId &&
        ((selection.fromStationId === a && selection.toStationId === b) ||
          (selection.fromStationId === b && selection.toStationId === a));
      const isHoveredSec =
        hovered?.kind === 'SECTION' &&
        hovered.lineId === lineId &&
        ((hovered.fromStationId === a && hovered.toStationId === b) ||
          (hovered.fromStationId === b && hovered.toStationId === a));

      sectionBoxes.push({
        x1: xLeft + 14,
        y1: railY - 16,
        x2: xRight - 14,
        y2: railY + 16,
        result: {
          kind: 'SECTION',
          sectionKey: `${lineId}:${a}:${b}`,
          lineId,
          fromStationId: a,
          toStationId: b,
        },
      });

      const segX1 = xLeft + 14;
      const segX2 = xRight - 14;
      const segW = Math.max(8, segX2 - segX1);

      if (isSelectedSec || isHoveredSec) {
        drawRoundedRect(ctx, segX1 - 2, railY - railBarH * 0.5 - 4, segW + 4, railBarH + 8, 4);
        ctx.strokeStyle = isSelectedSec ? '#38BDF8' : 'rgba(248, 250, 252, 0.55)';
        ctx.lineWidth = isSelectedSec ? 1.8 : 1.2;
        ctx.stroke();
      }

      if (chain.length === 0) {
        // Fallback neutral rail bar if no block chain found
        ctx.fillStyle = '#253241';
        ctx.fillRect(segX1, railY - 3, segW, 6);
        continue;
      }

      let hasSuspend = false;
      let minTsr: number | null = null;
      const blockGap = 2.5;
      const pairKey = a < b ? `${a}|${b}` : `${b}|${a}`;
      const hasUnconfirmed =
        unconfirmedSectionPairs.has(pairKey) ||
        chain.some((blk) => unconfirmedBlockIds.has(blk.id));
      const notchLabels: Array<{
        cx: number;
        code: string;
        color: string;
        isStop: boolean;
      }> = [];

      for (const blk of chain) {
        const bx1 = isAsc
          ? segX1 + segW * blk.startProgress
          : segX2 - segW * blk.endProgress;
        const bx2 = isAsc
          ? segX1 + segW * blk.endProgress
          : segX2 - segW * blk.startProgress;
        const bw = Math.max(3, bx2 - bx1 - blockGap);
        const rx = bx1 + blockGap * 0.5;
        const ry = railY - railBarH * 0.5;

        if (blk.suspended) {
          hasSuspend = true;
          ctx.fillStyle = '#3B0A0F';
          ctx.fillRect(rx, ry, bw, railBarH);
          ctx.save();
          ctx.strokeStyle = '#EF4444';
          ctx.lineWidth = 2.0;
          ctx.setLineDash([5, 4]);
          ctx.lineDashOffset = -animTimeSec * 14;
          ctx.beginPath();
          ctx.moveTo(rx, railY);
          ctx.lineTo(rx + bw, railY);
          ctx.stroke();
          ctx.restore();
        } else {
          const isOccupied = blk.occupiedByTrainIds.length > 0;
          const ind = isAtcLine
            ? formatSignalIndication(lineId, blk.aspect, blk.atcLimitKmh)
            : null;
          const aspectColor = ind ? ind.color : ASPECT_COLORS[blk.aspect];
          // Block body
          ctx.fillStyle = isOccupied
            ? '#1E293B'
            : blk.aspect === 'G' && (!ind || ind.speedKmh >= 90)
              ? 'rgba(36, 201, 122, 0.28)'
              : `${aspectColor}38`;
          ctx.fillRect(rx, ry, bw, railBarH);

          // Crisp colored rail stripe inside block
          ctx.fillStyle = isOccupied ? '#F8FAFC' : aspectColor;
          ctx.fillRect(rx, railY - 2.5, bw, 5);

          // Block frame border
          ctx.strokeStyle = isOccupied ? line.color : aspectColor;
          ctx.lineWidth = isOccupied ? 1.8 : 1.0;
          ctx.strokeRect(rx, ry, bw, railBarH);

          // TSR amber overlay border
          if (blk.tsrSpeedKmh !== null) {
            minTsr = minTsr === null ? blk.tsrSpeedKmh : Math.min(minTsr, blk.tsrSpeedKmh);
            ctx.save();
            ctx.strokeStyle = '#F59E0B';
            ctx.lineWidth = 1.6;
            ctx.setLineDash([4, 3]);
            ctx.strokeRect(rx - 0.5, ry - 2, bw + 1, railBarH + 4);
            ctx.restore();
          }

          // Signal failure pulsing marker
          if (blk.signalFailed) {
            const cx = rx + bw * 0.5;
            ctx.beginPath();
            ctx.arc(cx, railY, 5 + pulse * 3, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(239, 68, 68, ${0.45 + pulse * 0.45})`;
            ctx.lineWidth = 1.6;
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(cx, railY, 3, 0, Math.PI * 2);
            ctx.fillStyle = '#F59E0B';
            ctx.fill();
          }

          // Queue crisp digital speed notch label on restricted D-ATC / CS-ATC blocks
          if (ind && (blk.aspect !== 'G' || blk.atcLimitKmh < 90) && bw >= 16) {
            notchLabels.push({
              cx: rx + bw * 0.5,
              code: ind.code,
              color: ind.color,
              isStop: ind.speedKmh === 0,
            });
          }
        }
      }

      // Draw queued digital ATC speed notch labels cleanly above block strokes
      if (notchLabels.length > 0) {
        ctx.save();
        ctx.font = '800 8px ui-monospace, "SF Mono", Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const nl of notchLabels) {
          const nw = 16;
          const nh = 10;
          drawRoundedRect(ctx, nl.cx - nw * 0.5, railY - nh * 0.5, nw, nh, 2);
          ctx.fillStyle = nl.isStop ? '#3B0A0F' : '#090E14';
          ctx.fill();
          ctx.strokeStyle = nl.color;
          ctx.lineWidth = 0.9;
          ctx.stroke();
          ctx.fillStyle = nl.isStop ? '#FEE2E2' : nl.color;
          ctx.fillText(nl.code, nl.cx, railY + 0.4);
        }
        ctx.restore();
      }

      // Direction tiny chevron hint / status tags on rail midpoint
      const midSegX = (segX1 + segX2) * 0.5;
      const badgeY = dir === dir0 ? railY + railBarH * 0.5 + 10 : railY - railBarH * 0.5 - 10;
      const stackStep = dir === dir0 ? 15 : -15;
      const pulseBorder = `rgba(239, 68, 68, ${(0.72 + pulse * 0.28).toFixed(3)})`;

      if (hasUnconfirmed) {
        if (hasSuspend) {
          drawStatusTag(ctx, midSegX, badgeY, '運転見合わせ', '#450A0A', '#EF4444', '#FCA5A5');
          drawStatusTag(
            ctx,
            midSegX,
            badgeY + stackStep,
            '確認中・再開厳禁',
            '#580B0E',
            pulseBorder,
            '#FEE2E2',
            { fontSize: 8.5, borderWidth: 1.3 },
          );
        } else {
          drawStatusTag(
            ctx,
            midSegX,
            badgeY,
            '確認中・再開厳禁',
            '#580B0E',
            pulseBorder,
            '#FEE2E2',
            { fontSize: 8.5, borderWidth: 1.3 },
          );
        }
      } else if (hasSuspend) {
        drawStatusTag(ctx, midSegX, badgeY, '運転見合わせ', '#450A0A', '#EF4444', '#FCA5A5');
      } else if (minTsr !== null) {
        drawStatusTag(ctx, midSegX, badgeY, `徐行${minTsr}`, '#3B2606', '#F59E0B', '#FCD34D');
      } else if (metrics.stepX >= 106) {
        // Subtle directional arrow
        ctx.fillStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.beginPath();
        if (isAsc) {
          ctx.moveTo(midSegX + 4, badgeY);
          ctx.lineTo(midSegX - 3, badgeY - 3.2);
          ctx.lineTo(midSegX - 3, badgeY + 3.2);
        } else {
          ctx.moveTo(midSegX - 4, badgeY);
          ctx.lineTo(midSegX + 3, badgeY - 3.2);
          ctx.lineTo(midSegX + 3, badgeY + 3.2);
        }
        ctx.closePath();
        ctx.fill();
      }
    }

    // JY loop wrap indicator stubs at start/end
    if (isLoop) {
      const xStart = getStationX(0);
      const xEnd = getStationX(n - 1);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = `${line.color}99`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(xStart - 14, railY);
      ctx.lineTo(xStart - 44, railY);
      ctx.moveTo(xEnd + 14, railY);
      ctx.lineTo(xEnd + 44, railY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = '600 9.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.fillStyle = '#94A3B8';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('←品川', xStart - 28, railY + (dir === dir0 ? 13 : -13));
      ctx.fillText('大崎→', xEnd + 28, railY + (dir === dir0 ? 13 : -13));
      ctx.restore();
    }
  };

  renderRailSegments(dir0, upperRailY, upperAsc);
  renderRailSegments(dir1, lowerRailY, lowerAsc);

  // 3. Station platform slots & center plaques
  for (let i = 0; i < n; i += 1) {
    const x = getStationX(i);
    if (x < -metrics.stepX || x > viewW + metrics.stepX) continue;
    const stId = stations[i];
    const st = STATIONS[stId];
    if (!st) continue;

    const isHeld = Boolean(stationHeld[stId]);
    const isSelected = selection.kind === 'STATION' && selection.stationId === stId;
    const isHovered = hovered?.kind === 'STATION' && hovered.stationId === stId;
    const hasIncident = incidentStationIds.has(stId);
    const hasUnconfirmedInc = unconfirmedStationIds.has(stId);
    const mission = missionByStation.get(stId);
    const isMissionActive = mission?.status === 'ACTIVE';
    const crowd = crowds?.[stId];
    const crowdPct = clamp(crowd?.crowdPct ?? 0, 0, 100);
    const isRestricted = Boolean(crowd?.entryRestricted);
    const showCrowdGauge =
      (st.isMajorHub && !st.isJunction) || crowdPct >= 30 || isRestricted;
    const stackSafetyAbove = hasUnconfirmedInc && isHeld;

    // Platform track-circuit bars on upper & lower rails
    for (const railY of [upperRailY, lowerRailY]) {
      drawRoundedRect(ctx, x - 14, railY - 7, 28, 14, 3);
      ctx.fillStyle = isHeld || hasUnconfirmedInc ? '#450A0A' : '#182230';
      ctx.fill();
      ctx.strokeStyle =
        isHeld || hasUnconfirmedInc
          ? '#EF4444'
          : isSelected
            ? '#38BDF8'
            : isMissionActive
              ? '#F59E0B'
              : '#475569';
      ctx.lineWidth = isHeld || hasUnconfirmedInc || isSelected || isMissionActive ? 1.8 : 1.2;
      ctx.stroke();
    }

    // Station center plaque
    const plaqueW = Math.min(metrics.stepX - 10, 86);
    const plaqueH = 62;
    const px = x - plaqueW * 0.5;
    const py = midY - plaqueH * 0.5;

    stationBoxes.push({
      x1: px,
      y1: mission && stackSafetyAbove ? py - 31 : mission || stackSafetyAbove ? py - 16 : py,
      x2: px + plaqueW,
      y2: showCrowdGauge ? py + plaqueH + 13 : py + plaqueH,
      result: { kind: 'STATION', stationId: stId },
    });

    // Mission or fatal-hazard safety-clearance pulsing collar around station plaque
    if (hasUnconfirmedInc) {
      drawRoundedRect(ctx, px - 2.5, py - 2.5, plaqueW + 5, plaqueH + 5, 6.5);
      ctx.strokeStyle = `rgba(239, 68, 68, ${(0.58 + pulse * 0.42).toFixed(3)})`;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    } else if (mission) {
      drawRoundedRect(ctx, px - 2.5, py - 2.5, plaqueW + 5, plaqueH + 5, 6.5);
      ctx.strokeStyle = isMissionActive
        ? `rgba(245, 158, 11, ${(0.45 + pulse * 0.5).toFixed(3)})`
        : `rgba(56, 189, 248, ${(0.42 + pulse * 0.35).toFixed(3)})`;
      ctx.lineWidth = 2.0;
      ctx.stroke();
    }

    drawRoundedRect(ctx, px, py, plaqueW, plaqueH, 5);
    ctx.fillStyle = hasUnconfirmedInc
      ? 'rgba(88, 11, 14, 0.78)'
      : isHeld
        ? 'rgba(69, 10, 10, 0.72)'
        : '#131C27';
    ctx.fill();
    ctx.strokeStyle = isSelected
      ? '#38BDF8'
      : isHovered
        ? '#F8FAFC'
        : isHeld || hasUnconfirmedInc
          ? '#EF4444'
          : isMissionActive
            ? '#F59E0B'
            : mission
              ? '#38BDF8'
              : st.isMajorHub
                ? '#94A3B8'
                : '#283546';
    ctx.lineWidth = isSelected || isHeld || hasUnconfirmedInc || mission ? 1.8 : st.isMajorHub ? 1.4 : 1;
    ctx.stroke();

    // Crisp crimson safety-clearance badge stacked above plaque when plaque bottom shows 抑止
    if (stackSafetyAbove) {
      drawStatusTag(
        ctx,
        x,
        py - 9,
        '確認中・再開厳禁',
        '#580B0E',
        `rgba(239, 68, 68, ${(0.72 + pulse * 0.28).toFixed(3)})`,
        '#FEE2E2',
        { fontSize: 8.5, borderWidth: 1.3 },
      );
    }

    // Crisp amber mission badge (`要請`) right above the station plaque (stacked cleanly)
    if (mission) {
      const mLabel = isMissionActive ? '要請' : '追跡';
      const mBg = isMissionActive ? '#451A03' : '#082F49';
      const mBorder = isMissionActive ? '#F59E0B' : '#38BDF8';
      const mFg = isMissionActive ? '#FDE68A' : '#BAE6FD';
      drawStatusTag(ctx, x, stackSafetyAbove ? py - 24 : py - 9, mLabel, mBg, mBorder, mFg);
    }

    // Station numbering badge (JY01 etc.)
    const code = st.numbers[lineId] ?? (st.isJunction ? '信号場' : '');
    if (code) {
      const cw = Math.max(38, code.length * 7 + 12);
      const ch = 15;
      drawRoundedRect(ctx, x - cw * 0.5, py + 6, cw, ch, 3);
      ctx.fillStyle = st.isJunction ? '#F2C94C' : line.color;
      ctx.fill();
      ctx.fillStyle = st.isJunction ? '#0B1016' : contrastTextColor(line.color);
      ctx.font = '700 9.5px ui-monospace, "SF Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(code, x, py + 6 + ch * 0.5 + 0.5);
    }

    // Japanese station name
    ctx.fillStyle = isHeld ? '#FCA5A5' : '#EEF2F7';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const nameFont = st.nameJa.length >= 6 ? 10.5 : st.isMajorHub ? 12.5 : 11.5;
    ctx.font = `${st.isMajorHub ? '700' : '600'} ${nameFont}px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif`;
    const maxNameW = plaqueW - 8;
    ctx.fillText(st.nameJa, x, py + 34, maxNameW);

    // Hub / Held / Incident status line
    if (isHeld) {
      drawStatusTag(ctx, x, py + 52, '抑止', '#7F1D1D', '#EF4444', '#FECACA');
    } else if (hasUnconfirmedInc) {
      drawStatusTag(
        ctx,
        x,
        py + 52,
        '確認中・再開厳禁',
        '#580B0E',
        `rgba(239, 68, 68, ${(0.72 + pulse * 0.28).toFixed(3)})`,
        '#FEE2E2',
        { fontSize: 8.5, borderWidth: 1.3 },
      );
    } else if (hasIncident) {
      drawStatusTag(ctx, x, py + 52, '障害発生', '#451A03', '#F59E0B', '#FDE68A');
    } else if (st.isMajorHub) {
      ctx.fillStyle = '#94A3B8';
      ctx.font = '600 9px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.fillText('主要拠点', x, py + 52);
    } else if (st.canTurnbackLines.includes(lineId)) {
      ctx.fillStyle = '#64748B';
      ctx.font = '500 9px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.fillText('折返可', x, py + 52);
    }

    // Slim platform crowding gauge bar below station plaque (`crowdPct >= 30%` or major hub)
    if (showCrowdGauge) {
      const isCrit = isRestricted || crowdPct >= 80;
      const fillColor = isCrit ? '#EF4444' : crowdPct >= 55 ? '#F59E0B' : '#10B981';
      const gh = 5;
      const gy = py + plaqueH + 5;
      const tagW = isRestricted ? 24 : 0;
      const tagGap = isRestricted ? 3 : 0;
      const gw = isRestricted ? Math.min(plaqueW - tagW - tagGap - 4, 42) : Math.min(plaqueW - 10, 58);
      const totalW = gw + tagGap + tagW;
      const gx = x - totalW * 0.5;

      // Dark matte frame with hairline border
      drawRoundedRect(ctx, gx, gy, gw, gh, 2);
      ctx.fillStyle = '#090E14';
      ctx.fill();

      const innerMaxW = Math.max(0, gw - 2);
      const fillW = crowdPct > 0 ? Math.max(1.5, innerMaxW * (crowdPct / 100)) : 0;
      if (fillW > 0) {
        ctx.save();
        if (isCrit) {
          ctx.globalAlpha = 0.7 + pulse * 0.3;
        }
        drawRoundedRect(ctx, gx + 1, gy + 1, fillW, gh - 2, 1);
        ctx.fillStyle = fillColor;
        ctx.fill();
        ctx.restore();
      }

      drawRoundedRect(ctx, gx, gy, gw, gh, 2);
      ctx.strokeStyle = isCrit
        ? `rgba(239, 68, 68, ${(0.55 + pulse * 0.45).toFixed(3)})`
        : '#334155';
      ctx.lineWidth = isCrit ? 1.15 : 0.9;
      ctx.stroke();

      if (isRestricted) {
        const bx = gx + gw + tagGap;
        const bh = 11;
        const by = gy + gh * 0.5 - bh * 0.5;
        drawRoundedRect(ctx, bx, by, tagW, bh, 2);
        ctx.fillStyle = '#450A0A';
        ctx.fill();
        ctx.strokeStyle = `rgba(239, 68, 68, ${(0.62 + pulse * 0.38).toFixed(3)})`;
        ctx.lineWidth = 0.9;
        ctx.stroke();
        ctx.fillStyle = '#FECACA';
        ctx.font = '700 8px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('規制', bx + tagW * 0.5, by + bh * 0.5 + 0.4);
      }
    }
  }

  // 4. Live train blocks on upper & lower rails
  const renderTrainBlock = (train: TrainState): void => {
    const isUpper = train.direction === dir0;
    const railY = isUpper ? upperRailY : lowerRailY;
    const isAsc = isUpper ? upperAsc : lowerAsc;
    const tx = resolveTrainX(
      train,
      lineId,
      blocks,
      stationIdxMap,
      getStationX,
      n,
      isLoop,
      metrics.stepX,
    );
    if (tx === null || tx < -90 || tx > viewW + 90) return;

    const isHeld = train.state === 'HELD' || train.heldByDispatcher;
    const isFaulted = train.state === 'FAULTED';
    const isWaiting = train.state === 'WAITING_SIGNAL';
    const isSelected = selection.kind === 'TRAIN' && selection.trainId === train.id;
    const isHovered = hovered?.kind === 'TRAIN' && hovered.train.id === train.id;
    const delayMin = train.delaySec >= 60 ? Math.floor(train.delaySec / 60) : 0;

    const cardW = isAtcLine ? 94 : 80;
    const cardH = 38;
    const cx = tx - cardW * 0.5;
    // Place upper train cards just above upper rail; lower train cards just below lower rail
    const cy = isUpper ? railY - railBarH * 0.5 - cardH - 5 : railY + railBarH * 0.5 + 5;

    trainBoxes.push({
      x1: cx - 3,
      y1: Math.min(cy, railY - 10),
      x2: cx + cardW + 3,
      y2: Math.max(cy + cardH, railY + 10),
      result: { kind: 'TRAIN', train },
    });

    // Connector stem down/up to the live rail marker
    ctx.strokeStyle = isFaulted ? '#EF4444' : isHeld ? '#F59E0B' : line.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(tx, isUpper ? cy + cardH : cy);
    ctx.lineTo(tx, isUpper ? railY - 5 : railY + 5);
    ctx.stroke();

    // Directional capsule dot directly on rail
    ctx.beginPath();
    ctx.arc(tx, railY, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = isFaulted ? '#EF4444' : isWaiting ? '#EF4444' : line.color;
    ctx.fill();
    ctx.strokeStyle = '#0B1016';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Pulsing warning halo for FAULTED / HELD
    if (isFaulted || isHeld) {
      drawRoundedRect(ctx, cx - 3, cy - 3, cardW + 6, cardH + 6, 7);
      ctx.strokeStyle = isFaulted
        ? `rgba(239, 68, 68, ${0.45 + pulse * 0.55})`
        : `rgba(245, 158, 11, ${0.45 + pulse * 0.5})`;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }

    // Train card background
    drawRoundedRect(ctx, cx, cy, cardW, cardH, 5);
    ctx.fillStyle = isFaulted ? '#2C0D12' : isHeld ? '#291D08' : '#131D29';
    ctx.fill();
    ctx.strokeStyle = isSelected
      ? '#38BDF8'
      : isHovered
        ? '#F8FAFC'
        : isFaulted
          ? '#EF4444'
          : isHeld
            ? '#F59E0B'
            : line.color;
    ctx.lineWidth = isSelected ? 2.0 : 1.3;
    ctx.stroke();

    // Top color bar
    ctx.fillStyle = isFaulted ? '#EF4444' : line.color;
    ctx.fillRect(cx + 3, cy + 1, cardW - 6, 3);

    // Direction triangle nose on leading edge
    const noseX = isAsc ? cx + cardW + 1 : cx - 1;
    const noseY = cy + cardH * 0.5;
    ctx.fillStyle = isWaiting ? '#EF4444' : line.color;
    ctx.beginPath();
    if (isAsc) {
      ctx.moveTo(noseX + 5, noseY);
      ctx.lineTo(noseX, noseY - 4.5);
      ctx.lineTo(noseX, noseY + 4.5);
    } else {
      ctx.moveTo(noseX - 5, noseY);
      ctx.lineTo(noseX, noseY - 4.5);
      ctx.lineTo(noseX, noseY + 4.5);
    }
    ctx.closePath();
    ctx.fill();

    // Row 1: trainNumber + type tag
    ctx.font = '700 10.5px ui-monospace, "SF Mono", Consolas, monospace';
    ctx.fillStyle = '#F1F5F9';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(train.trainNumber, cx + 6, cy + 14);

    const tm = getTrainTypeMeta(train.trainType);
    const tw = tm.short.length > 1 ? 26 : 16;
    drawRoundedRect(ctx, cx + cardW - tw - 4, cy + 7, tw, 13, 2.5);
    ctx.fillStyle = tm.bg;
    ctx.fill();
    ctx.fillStyle = tm.fg;
    ctx.font = '700 8.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(tm.short, cx + cardW - tw * 0.5 - 4, cy + 14);

    // Row 2: speed + (optional digital ATC cab-signal badge) + cars / delay badge
    ctx.textAlign = 'left';
    ctx.font = isAtcLine
      ? '600 8.5px ui-monospace, "SF Mono", Consolas, monospace'
      : '600 9.5px ui-monospace, "SF Mono", Consolas, monospace';
    ctx.fillStyle = isFaulted ? '#FCA5A5' : isHeld ? '#FCD34D' : '#94A3B8';
    const spdStr = isFaulted
      ? '故障'
      : isHeld
        ? '抑止'
        : `${Math.round(train.speedKmh)}km`;
    ctx.fillText(spdStr, cx + (isAtcLine ? 5 : 6), cy + 29);

    if (isAtcLine) {
      const sigInd = formatSignalIndication(
        train.lineId,
        isFaulted || isHeld ? 'R' : train.aspect,
        isFaulted || isHeld ? 0 : train.atcLimitKmh,
      );
      const bx = cx + 31;
      const by = cy + 22;
      const bw = 24;
      const bh = 13;
      const isStopCode = sigInd.speedKmh === 0;
      drawRoundedRect(ctx, bx, by, bw, bh, 2.5);
      ctx.fillStyle = isStopCode ? '#3B0A0F' : '#090E14';
      ctx.fill();
      ctx.strokeStyle = sigInd.color;
      ctx.lineWidth = 1.05;
      ctx.stroke();
      ctx.fillStyle = isStopCode ? '#FEE2E2' : sigInd.color;
      ctx.font = '800 8.5px ui-monospace, "SF Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(sigInd.code, bx + bw * 0.5, by + bh * 0.5 + 0.5);
    }

    if (delayMin > 0) {
      const dTxt = `+${delayMin}`;
      const dw = dTxt.length * 6.2 + 8;
      drawRoundedRect(ctx, cx + cardW - dw - 4, cy + 22, dw, 13, 2.5);
      ctx.fillStyle = delayMin >= 5 ? '#991B1B' : '#78350F';
      ctx.fill();
      ctx.fillStyle = delayMin >= 5 ? '#FECACA' : '#FDE68A';
      ctx.font = '700 9px ui-monospace, "SF Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(dTxt, cx + cardW - dw * 0.5 - 4, cy + 29);
    } else {
      ctx.textAlign = 'right';
      ctx.fillStyle = '#64748B';
      ctx.font = '500 9px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.fillText(`${train.carCount}両`, cx + cardW - 5, cy + 29);
    }
  };

  // Sort so selected/hovered/faulted draw last (on top)
  lineTrains.sort((a, b) => {
    const score = (t: TrainState): number => {
      if (selection.kind === 'TRAIN' && selection.trainId === t.id) return 4;
      if (hovered?.kind === 'TRAIN' && hovered.train.id === t.id) return 3;
      if (t.state === 'FAULTED') return 2;
      if (t.state === 'HELD' || t.heldByDispatcher) return 1;
      return 0;
    };
    return score(a) - score(b);
  });

  for (const t of lineTrains) {
    renderTrainBlock(t);
  }

  ctx.restore(); // End scroll clip

  // 5. Sticky left direction header labels
  const renderDirBadge = (dir: DirectionId, railY: number, isAsc: boolean): void => {
    const lbl = line.directionLabels[dir] ?? dir;
    const arrow = isAsc ? `${lbl} →` : `← ${lbl}`;
    drawRoundedRect(ctx, 8, railY - 17, 74, 34, 5);
    ctx.fillStyle = 'rgba(13, 20, 29, 0.94)';
    ctx.fill();
    ctx.strokeStyle = line.color;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.fillStyle = '#94A3B8';
    ctx.font = '700 8.5px ui-monospace, "SF Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(dir, 45, railY - 7);

    ctx.fillStyle = '#E2E8F0';
    ctx.font = '600 9.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    ctx.fillText(arrow, 45, railY + 7, 68);
  };
  renderDirBadge(dir0, upperRailY, upperAsc);
  renderDirBadge(dir1, lowerRailY, lowerAsc);

  // 6. Top ATOS Header Bar
  ctx.fillStyle = '#101720';
  ctx.fillRect(0, 0, viewW, headerH);
  ctx.strokeStyle = '#1F2C3B';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, headerH - 0.5);
  ctx.lineTo(viewW, headerH - 0.5);
  ctx.stroke();

  // Official line color badge
  drawRoundedRect(ctx, 12, 10, 38, 24, 4);
  ctx.fillStyle = line.color;
  ctx.fill();
  ctx.fillStyle = contrastTextColor(line.color);
  ctx.font = '800 13px ui-monospace, "SF Mono", Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(line.id, 31, 22.5);

  const headerTitle = `${line.nameJa}  ATOS進路・閉塞モニタ`;
  ctx.fillStyle = '#F1F5F9';
  ctx.font = '700 14px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(headerTitle, 60, 22.5);
  const titleW = ctx.measureText(headerTitle).width;

  // Right status summary text (omit duplicate signal system name when pill is visible)
  const metaText = isLoop
    ? `最高${line.maxSpeedKmh}km/h  環状（大崎↔品川）`
    : `最高${line.maxSpeedKmh}km/h  全${n}駅`;
  const rightText =
    viewW >= 740
      ? `在線 ${lineTrains.length}本 / 遅延 ${delayedCount} / 抑止 ${heldCount} / 故障 ${faultCount}   |   ${metaText}`
      : `在線 ${lineTrains.length}本 / 遅延 ${delayedCount}`;
  ctx.font = '500 11px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  ctx.fillStyle = '#94A3B8';
  ctx.textAlign = 'right';
  const rightW = ctx.measureText(rightText).width;
  ctx.fillText(rightText, viewW - 14, 22.5);

  // Clean security system pill right beside the line name
  const fullSysLabel =
    line.signalSystem === 'D-ATC'
      ? 'D-ATC（デジタル車内信号）'
      : line.signalSystem === 'CS-ATC'
        ? 'CS-ATC（車内信号）'
        : 'ATS-P（5現示色灯式）';
  const pillX = 60 + titleW + 12;
  const maxPillW = viewW - rightW - 28 - pillX;
  if (maxPillW >= 46) {
    ctx.font = '700 10.5px "Hiragino Sans", "Noto Sans JP", ui-monospace, Consolas, monospace';
    const fullW = ctx.measureText(fullSysLabel).width + 14;
    const pillLabel = fullW <= maxPillW ? fullSysLabel : line.signalSystem;
    const pillW = ctx.measureText(pillLabel).width + 14;
    if (pillW <= maxPillW) {
      const pillH = 20;
      const pillY = (headerH - pillH) * 0.5;
      drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 4);
      ctx.fillStyle = isAtcLine ? '#0F2436' : '#1E242E';
      ctx.fill();
      ctx.strokeStyle = isAtcLine ? '#38BDF8' : '#64748B';
      ctx.lineWidth = 1.0;
      ctx.stroke();
      ctx.fillStyle = isAtcLine ? '#BAE6FD' : '#CBD5E1';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(pillLabel, pillX + pillW * 0.5, headerH * 0.5 + 0.5);
    }
  }

  // 7. Footer bar with signal-system-specific legend & scroll indicator
  ctx.fillStyle = '#0D141C';
  ctx.fillRect(0, viewH - footerH, viewW, footerH);
  ctx.strokeStyle = '#1E2A38';
  ctx.beginPath();
  ctx.moveTo(0, viewH - footerH + 0.5);
  ctx.lineTo(viewW, viewH - footerH + 0.5);
  ctx.stroke();

  let lx = 14;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  if (isAtcLine) {
    const legendHead = `${line.signalSystem}速度指示:`;
    ctx.font = '700 10px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    ctx.fillStyle = '#BAE6FD';
    ctx.fillText(legendHead, lx, viewH - footerH * 0.5 + 0.5);
    lx += ctx.measureText(legendHead).width + 8;

    const notches = [90, 75, 60, 45, 25, 15, 0] as const;
    ctx.font = '800 9.5px ui-monospace, "SF Mono", Consolas, monospace';
    for (const notch of notches) {
      const ind = formatSignalIndication(lineId, notch === 0 ? 'R' : 'G', notch);
      const isStop = notch === 0;
      const bw = 20;
      const bh = 14;
      const by = viewH - footerH * 0.5 - bh * 0.5;
      drawRoundedRect(ctx, lx, by, bw, bh, 2.5);
      ctx.fillStyle = isStop ? '#3B0A0F' : '#090E14';
      ctx.fill();
      ctx.strokeStyle = ind.color;
      ctx.lineWidth = 1.0;
      ctx.stroke();
      ctx.fillStyle = isStop ? '#FEE2E2' : ind.color;
      ctx.textAlign = 'center';
      ctx.fillText(ind.code, lx + bw * 0.5, viewH - footerH * 0.5 + 0.5);
      lx += bw + 5;
    }
    ctx.textAlign = 'left';
  } else {
    const aspects: Array<{ code: keyof typeof ASPECT_COLORS; label: string }> = [
      { code: 'G', label: 'G 進行' },
      { code: 'YG', label: 'YG 減速' },
      { code: 'Y', label: 'Y 注意' },
      { code: 'YY', label: 'YY 警戒' },
      { code: 'R', label: 'R 停止' },
    ];
    ctx.font = '600 10px "Hiragino Sans", "Noto Sans JP", ui-monospace, Consolas, monospace';
    for (const a of aspects) {
      ctx.fillStyle = ASPECT_COLORS[a.code];
      ctx.fillRect(lx, viewH - footerH * 0.5 - 3, 12, 6);
      lx += 16;
      ctx.fillStyle = '#94A3B8';
      ctx.fillText(a.label, lx, viewH - footerH * 0.5 + 0.5);
      lx += ctx.measureText(a.label).width + 12;
    }
  }

  if (metrics.maxScrollX > 0) {
    // Crisp scrollbar track on right half of footer
    const barW = Math.min(260, viewW * 0.35);
    const barX = viewW - barW - 16;
    const barY = viewH - footerH * 0.5 - 3;
    ctx.fillStyle = '#1E293B';
    drawRoundedRect(ctx, barX, barY, barW, 6, 3);
    ctx.fill();

    const thumbW = Math.max(24, (viewW / metrics.contentWidth) * barW);
    const thumbX = barX + (scrollX / metrics.maxScrollX) * (barW - thumbW);
    ctx.fillStyle = line.color;
    drawRoundedRect(ctx, thumbX, barY, thumbW, 6, 3);
    ctx.fill();
  }

  ctx.restore();

  // Build hit-test closure (priority: trains > stations > sections)
  return {
    hitTest: (sx: number, sy: number): HitTestResult => {
      if (sy < headerH || sy > viewH - footerH) return null;
      for (let i = trainBoxes.length - 1; i >= 0; i -= 1) {
        const b = trainBoxes[i];
        if (sx >= b.x1 && sx <= b.x2 && sy >= b.y1 && sy <= b.y2) return b.result;
      }
      for (let i = stationBoxes.length - 1; i >= 0; i -= 1) {
        const b = stationBoxes[i];
        if (sx >= b.x1 && sx <= b.x2 && sy >= b.y1 && sy <= b.y2) return b.result;
      }
      for (let i = sectionBoxes.length - 1; i >= 0; i -= 1) {
        const b = sectionBoxes[i];
        if (sx >= b.x1 && sx <= b.x2 && sy >= b.y1 && sy <= b.y2) return b.result;
      }
      return null;
    },
  };
}

function drawStatusTag(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  text: string,
  bg: string,
  border: string,
  fg: string,
  opts?: { fontSize?: number; borderWidth?: number },
): void {
  ctx.save();
  const fontSize = opts?.fontSize ?? 9;
  ctx.font = `700 ${fontSize}px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif`;
  const w = ctx.measureText(text).width + 8;
  const h = 14;
  drawRoundedRect(ctx, cx - w * 0.5, cy - h * 0.5, w, h, 3);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = opts?.borderWidth ?? 1;
  ctx.stroke();
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cx, cy + 0.5);
  ctx.restore();
}
