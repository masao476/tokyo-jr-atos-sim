/**
 * TOKYO ATOS-23 — 1-Line Mini-Diagram ("Suji" / ダイヤグラム) Canvas Renderer
 * (src/render/miniDiagramCanvas.ts)
 *
 * Authentic matte-dark JR East ATOS time-distance graph showing:
 * - Left station gutter with station number, hub emphasis, held chip & crowd micro-bar
 * - Top time axis (5-min grid lines) & bold cyan NOW vertical cursor
 * - Translucent crimson incident hazard bands
 * - Solid historical trajectories & dashed predicted future trajectories
 * - V-bounce return curves for short-turns & breakable loop (JY) seam wraps
 * - Predicted headway bunching diamond markers
 * - Exact screen-space hit-testing for trains & station rows
 */

import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import { formatClockHHMM, formatClockHHMMSS } from '../sim/engine';
import type {
  DiagramPoint,
  DiagramTrainTrack,
  DirectionId,
  LineDiagramSnapshot,
  LineId,
  TrainType,
} from '../sim/types';

export interface MiniDiagramRenderOptions {
  directionFilter: 'ALL' | DirectionId;
  selectedTrainId: string | null;
  hoveredTrainId: string | null;
  animTimeSec: number;
}

export type MiniDiagramHitResult =
  | { kind: 'TRAIN'; track: DiagramTrainTrack; x: number; y: number }
  | { kind: 'STATION'; stationId: string }
  | null;

const GUTTER_LEFT = 148;
const PAD_RIGHT = 24;
const PAD_TOP = 34;
const PAD_BOTTOM = 20;
const WRAP_BREAK_DELTA = 2.5;

function contrastTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#F8FAFC';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 158 ? '#0B1016' : '#F8FAFC';
}

function getTrackColor(lineId: LineId, type: TrainType, isExtra: boolean): string {
  if (isExtra) return '#34D399';
  switch (type) {
    case 'LIMITED_EXPRESS':
      return '#F87171';
    case 'SPECIAL_RAPID':
      return '#FB923C';
    case 'COMMUTER_RAPID':
    case 'RAPID':
      return '#FBBF24';
    case 'OUT_OF_SERVICE':
      return '#64748B';
    case 'LOCAL':
    default:
      return LINES[lineId]?.color ?? '#38BDF8';
  }
}

function distToSegmentSq(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return (px - projX) * (px - projX) + (py - projY) * (py - projY);
}

function drawPolyline(
  ctx: CanvasRenderingContext2D,
  pts: DiagramPoint[],
  toX: (sec: number) => number,
  toY: (posIdx: number) => number,
): void {
  if (pts.length < 2) return;
  let started = false;
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const x = toX(p.simTimeSec);
    const y = toY(p.posIdx);
    if (!started) {
      ctx.moveTo(x, y);
      started = true;
      continue;
    }
    const prev = pts[i - 1];
    if (Math.abs(p.posIdx - prev.posIdx) > WRAP_BREAK_DELTA) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();
}

export function renderMiniDiagram(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  data: LineDiagramSnapshot,
  options: MiniDiagramRenderOptions,
): { hitTest: (sx: number, sy: number) => MiniDiagramHitResult } {
  const emptyHit = () => null;
  if (width <= 10 || height <= 10 || data.stationIds.length < 2) {
    return { hitTest: emptyHit };
  }

  const plotX = GUTTER_LEFT;
  const plotW = Math.max(80, width - GUTTER_LEFT - PAD_RIGHT);
  const plotY = PAD_TOP;
  const plotH = Math.max(80, height - PAD_TOP - PAD_BOTTOM);
  const maxPosIdx = Math.max(1, data.stationIds.length - 1);
  const timeSpan = Math.max(60, data.windowEndSec - data.windowStartSec);

  const toX = (sec: number) => plotX + ((sec - data.windowStartSec) / timeSpan) * plotW;
  const toY = (posIdx: number) => plotY + (posIdx / maxPosIdx) * plotH;

  // Background
  ctx.fillStyle = '#0B1016';
  ctx.fillRect(0, 0, width, height);

  // Plot area slate
  ctx.fillStyle = '#0F1620';
  ctx.fillRect(plotX, plotY, plotW, plotH);

  // Horizontal station rows
  ctx.font = '600 10.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  const compactLabels = data.stationIds.length > 24 && plotH < 520;
  for (let i = 0; i < data.stationIds.length; i += 1) {
    const sid = data.stationIds[i];
    const st = STATIONS[sid];
    const y = toY(i);
    const isMajor = Boolean(st?.isMajorHub || i === 0 || i === maxPosIdx);

    // Subtle alternating stripe
    if (i % 2 === 0 && i < maxPosIdx) {
      const nextY = toY(i + 1);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.015)';
      ctx.fillRect(plotX, y, plotW, nextY - y);
    }

    ctx.strokeStyle = isMajor ? '#28384A' : '#182230';
    ctx.lineWidth = isMajor ? 1.1 : 0.7;
    ctx.beginPath();
    ctx.moveTo(plotX, y);
    ctx.lineTo(plotX + plotW, y);
    ctx.stroke();

    // Left station gutter info (skip very tight minor labels only if necessary)
    if (!compactLabels || isMajor || i % 2 === 0) {
      const lineDef = LINES[data.lineId];
      const numCode = st?.numbers[data.lineId] ?? '';
      const crowd = data.stationCrowds[sid];
      const held = Boolean(data.stationHeld[sid]);

      // Small station number badge
      if (numCode && !compactLabels) {
        ctx.fillStyle = lineDef?.color ?? '#475569';
        ctx.fillRect(8, y - 6, 26, 12);
        ctx.fillStyle = contrastTextColor(lineDef?.color ?? '#475569');
        ctx.font = '700 8px ui-monospace, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(numCode, 21, y + 0.5);
      }

      // Station name
      const nameX = numCode && !compactLabels ? 39 : 10;
      ctx.fillStyle = isMajor ? '#E6EDF5' : '#94A3B8';
      ctx.font = isMajor
        ? '700 10.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif'
        : '500 9.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const label = st?.nameJa ?? sid;
      const suffix = held ? ' [抑]' : '';
      ctx.fillText(`${label}${suffix}`, nameX, y + 0.5);

      // Tiny crowd bar on right edge of gutter
      if (crowd && !st?.isJunction) {
        const bx = GUTTER_LEFT - 42;
        const bw = 34;
        const bh = 4;
        ctx.fillStyle = '#1E293B';
        ctx.fillRect(bx, y - bh * 0.5, bw, bh);
        const pct = Math.max(0, Math.min(100, crowd.crowdPct));
        ctx.fillStyle =
          crowd.entryRestricted || pct >= 80
            ? '#EF4444'
            : pct >= 55
              ? '#F59E0B'
              : '#10B981';
        ctx.fillRect(bx, y - bh * 0.5, (bw * pct) / 100, bh);
        if (crowd.entryRestricted) {
          ctx.strokeStyle = '#EF4444';
          ctx.lineWidth = 1;
          ctx.strokeRect(bx - 0.5, y - bh * 0.5 - 0.5, bw + 1, bh + 1);
        }
      }
    }
  }

  // Vertical 5-minute time grid lines
  const gridStepSec = 300;
  const firstGrid = Math.ceil(data.windowStartSec / gridStepSec) * gridStepSec;
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  for (let sec = firstGrid; sec <= data.windowEndSec; sec += gridStepSec) {
    const x = toX(sec);
    if (x < plotX + 4 || x > plotX + plotW - 4) continue;
    ctx.strokeStyle = '#1B2736';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, plotY);
    ctx.lineTo(x, plotY + plotH);
    ctx.stroke();

    ctx.fillStyle = '#7E95AE';
    ctx.fillText(formatClockHHMM(sec), x, plotY - 6);
  }

  // Clip plot area for bands & trajectories
  ctx.save();
  ctx.beginPath();
  ctx.rect(plotX, plotY, plotW, plotH);
  ctx.clip();

  // Translucent crimson incident hazard bands
  for (const band of data.incidentBands) {
    const x1 = toX(band.startSec);
    const x2 = toX(band.endSec);
    const y1 = toY(band.fromPosIdx);
    const y2 = toY(band.toPosIdx);
    const bh = Math.max(10, y2 - y1);
    const bw = Math.max(8, x2 - x1);
    ctx.fillStyle = band.protectionRadio
      ? 'rgba(220, 38, 38, 0.28)'
      : 'rgba(245, 158, 11, 0.20)';
    ctx.fillRect(x1, y1, bw, bh);
    ctx.strokeStyle = band.protectionRadio ? '#EF4444' : '#F59E0B';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x1, y1, bw, bh);

    ctx.fillStyle = band.protectionRadio ? '#FEE2E2' : '#FDE68A';
    ctx.font = '700 9.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(
      band.protectionRadio ? `⛔ ${band.title}` : `⚠ ${band.title}`,
      x1 + 4,
      y1 + 2,
    );
  }

  // Train trajectories (draw muted non-selected first, selected/hovered on top)
  const sortedTracks = [...data.tracks].sort((a, b) => {
    const aSel = a.trainId === options.selectedTrainId || a.trainId === options.hoveredTrainId ? 1 : 0;
    const bSel = b.trainId === options.selectedTrainId || b.trainId === options.hoveredTrainId ? 1 : 0;
    return aSel - bSel;
  });

  const hitSegments: Array<{
    track: DiagramTrainTrack;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }> = [];
  const hitDots: Array<{
    track: DiagramTrainTrack;
    x: number;
    y: number;
    labelRightX: number;
  }> = [];

  for (const track of sortedTracks) {
    const dirMatch =
      options.directionFilter === 'ALL' || track.direction === options.directionFilter;
    const isSelected = track.trainId === options.selectedTrainId;
    const isHovered = track.trainId === options.hoveredTrainId;
    const baseColor = getTrackColor(track.lineId, track.trainType, track.isExtra);
    const alpha = !dirMatch ? 0.16 : isSelected || isHovered ? 1.0 : 0.78;
    const lineW = isSelected || isHovered ? 2.6 : track.isExtra ? 2.0 : 1.5;

    ctx.save();
    ctx.globalAlpha = alpha;

    // Delayed subtle amber halo
    if (dirMatch && track.delayMin >= 3 && !isSelected) {
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
      ctx.lineWidth = lineW + 2.5;
      ctx.setLineDash([]);
      drawPolyline(ctx, track.history, toX, toY);
    }

    // Solid history trajectory
    ctx.strokeStyle = isSelected ? '#38BDF8' : isHovered ? '#F8FAFC' : baseColor;
    ctx.lineWidth = lineW;
    ctx.setLineDash([]);
    drawPolyline(ctx, track.history, toX, toY);

    // Dashed projected trajectory
    ctx.setLineDash([5, 3]);
    drawPolyline(ctx, track.projected, toX, toY);
    ctx.setLineDash([]);

    // Current NOW dot
    const nowX = toX(data.simTimeSec);
    const nowY = toY(track.currentPosIdx);
    const isHeldOrFault =
      track.state === 'HELD' || track.state === 'FAULTED';
    ctx.fillStyle = isHeldOrFault ? '#EF4444' : isSelected ? '#38BDF8' : baseColor;
    ctx.beginPath();
    ctx.arc(nowX, nowY, isSelected || isHovered ? 4.4 : 3.0, 0, Math.PI * 2);
    ctx.fill();
    if (isSelected || isHovered || isHeldOrFault) {
      ctx.strokeStyle = '#0B1016';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Train number label next to NOW dot for selected/hovered/extra/delayed trains
    let labelRightX = nowX + 12;
    const shouldDrawLabel =
      dirMatch && (isSelected || isHovered || track.isExtra || track.delayMin >= 2 || data.tracks.length <= 24);
    if (shouldDrawLabel) {
      ctx.font = isSelected || isHovered
        ? '800 9.5px ui-monospace, Consolas, monospace'
        : '600 8.5px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = '#0B1016';
      const tag = `${track.trainNumber}${track.delayMin > 0 ? `+${track.delayMin}` : ''}`;
      labelRightX = nowX + 6 + ctx.measureText(tag).width + 4;
      ctx.strokeText(tag, nowX + 6, nowY);
      ctx.fillStyle = isSelected ? '#BAE6FD' : isHovered ? '#FFFFFF' : '#E2E8F0';
      ctx.fillText(tag, nowX + 6, nowY);
    }

    ctx.restore();

    // Register clickable NOW dot / label and trajectory segments
    if (dirMatch) {
      hitDots.push({
        track,
        x: nowX,
        y: nowY,
        labelRightX,
      });
      const registerPts = (pts: DiagramPoint[]) => {
        for (let i = 1; i < pts.length; i += 1) {
          if (Math.abs(pts[i].posIdx - pts[i - 1].posIdx) > WRAP_BREAK_DELTA) continue;
          hitSegments.push({
            track,
            x1: toX(pts[i - 1].simTimeSec),
            y1: toY(pts[i - 1].posIdx),
            x2: toX(pts[i].simTimeSec),
            y2: toY(pts[i].posIdx),
          });
        }
      };
      registerPts(track.history);
      registerPts(track.projected);
    }
  }

  // Predicted bunching diamond alerts
  const pulse = 0.5 + 0.5 * Math.sin(options.animTimeSec * 4.5);
  for (const alert of data.bunchingAlerts) {
    if (options.directionFilter !== 'ALL' && alert.direction !== options.directionFilter) continue;
    const ax = toX(alert.simTimeSec);
    const ay = toY(alert.posIdx);
    const r = 4.5 + pulse * 1.8;
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.35)';
    ctx.strokeStyle = '#F59E0B';
    ctx.lineWidth = 1.4;
    ctx.fillRect(-r, -r, r * 2, r * 2);
    ctx.strokeRect(-r, -r, r * 2, r * 2);
    ctx.restore();

    ctx.font = '700 8.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#FDE68A';
    ctx.fillText(`団子(${alert.headwaySec}s)`, ax + 8, ay);
  }

  ctx.restore(); // end plot clip

  // Bold cyan NOW vertical cursor line
  const nowLineX = toX(data.simTimeSec);
  ctx.strokeStyle = '#38BDF8';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(nowLineX, plotY - 4);
  ctx.lineTo(nowLineX, plotY + plotH);
  ctx.stroke();

  // NOW label pill above line
  const nowLabel = `現在 ${formatClockHHMMSS(data.simTimeSec)}`;
  ctx.font = '700 9.5px ui-monospace, Consolas, monospace';
  const tw = ctx.measureText(nowLabel).width + 10;
  ctx.fillStyle = '#0C4A6E';
  ctx.strokeStyle = '#38BDF8';
  ctx.lineWidth = 1;
  ctx.fillRect(nowLineX - tw * 0.5, 4, tw, 15);
  ctx.strokeRect(nowLineX - tw * 0.5, 4, tw, 15);
  ctx.fillStyle = '#E0F2FE';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(nowLabel, nowLineX, 11.5);

  // Outer plot border
  ctx.strokeStyle = '#243447';
  ctx.lineWidth = 1;
  ctx.strokeRect(plotX, plotY, plotW, plotH);

  // Hit-testing closure matching exact layout coordinates
  const hitTest = (sx: number, sy: number): MiniDiagramHitResult => {
    // 1) Station gutter click
    if (sx >= 0 && sx < plotX && sy >= plotY - 8 && sy <= plotY + plotH + 8) {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < data.stationIds.length; i += 1) {
        const d = Math.abs(sy - toY(i));
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0 && bestDist <= 14) {
        return { kind: 'STATION', stationId: data.stationIds[bestIdx] };
      }
      return null;
    }

    // 2) Train NOW dot / label hit test (reverse draw order, closest match)
    let bestDotTrack: DiagramTrainTrack | null = null;
    let bestDotScore = Infinity;
    for (let i = hitDots.length - 1; i >= 0; i -= 1) {
      const dot = hitDots[i];
      const dx = sx - dot.x;
      const dy = sy - dot.y;
      const dist = Math.hypot(dx, dy);
      const inLabelBox = sx >= dot.x - 6 && sx <= dot.labelRightX && Math.abs(dy) <= 9;
      if (dist <= 11 || inLabelBox) {
        const score = dist <= 11 ? dist : Math.abs(dy) + Math.max(0, sx - dot.x) * 0.12;
        if (score < bestDotScore) {
          bestDotScore = score;
          bestDotTrack = dot.track;
        }
      }
    }
    if (bestDotTrack) {
      return { kind: 'TRAIN', track: bestDotTrack, x: sx, y: sy };
    }

    // 3) Train trajectory segment hit test (<= 11px)
    let bestTrack: DiagramTrainTrack | null = null;
    let bestDSq = 11 * 11;
    for (let i = hitSegments.length - 1; i >= 0; i -= 1) {
      const seg = hitSegments[i];
      const dSq = distToSegmentSq(sx, sy, seg.x1, seg.y1, seg.x2, seg.y2);
      if (dSq <= bestDSq) {
        bestDSq = dSq;
        bestTrack = seg.track;
      }
    }
    if (bestTrack) {
      return { kind: 'TRAIN', track: bestTrack, x: sx, y: sy };
    }
    return null;
  };

  return { hitTest };
}
