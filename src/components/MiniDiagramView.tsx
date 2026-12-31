/**
 * TOKYO ATOS-23 — Interactive 1-Line Mini-Diagram View
 * (src/components/MiniDiagramView.tsx)
 *
 * Displays live historical + forward-projected train trajectories ("スジ")
 * for any of the 11 Tokyo 23-ward JR lines, with direction filtering,
 * 30m/60m horizon toggle, incident blockage bands, short-turn V-bounces,
 * predicted bunching alerts, hover tooltip, and click-to-select integration.
 */

import React, { useEffect, useRef, useState } from 'react';
import { LINE_ORDER, LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import {
  type MiniDiagramHitResult,
  renderMiniDiagram,
} from '../render/miniDiagramCanvas';
import type {
  DiagramTrainTrack,
  DirectionId,
  LineDiagramSnapshot,
  LineId,
  SelectionState,
  TrainType,
} from '../sim/types';

export interface MiniDiagramViewProps {
  lineId: LineId;
  onSelectLine: (id: LineId) => void;
  getDiagramData: (
    lineId: LineId,
    pastSec: number,
    futureSec: number,
  ) => LineDiagramSnapshot;
  selection: SelectionState;
  onSelect: (sel: SelectionState) => void;
  onOpenInterlocking: (stationId: string) => void;
  onSwitchView: (mode: 'NETWORK' | 'LINE_STRIP') => void;
}

const TRAIN_TYPE_JA: Record<TrainType, string> = {
  LOCAL: '各駅停車',
  RAPID: '快速',
  SPECIAL_RAPID: '特別快速',
  COMMUTER_RAPID: '通勤快速',
  LIMITED_EXPRESS: '特急',
  OUT_OF_SERVICE: '回送',
};

function contrastFg(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#F8FAFC';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 158 ? '#0B1016' : '#F8FAFC';
}

export const MiniDiagramView: React.FC<MiniDiagramViewProps> = ({
  lineId,
  onSelectLine,
  getDiagramData,
  selection,
  onSelect,
  onOpenInterlocking,
  onSwitchView,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 1 });
  const hitTestRef = useRef<(sx: number, sy: number) => MiniDiagramHitResult>(() => null);
  const hoveredTrainIdRef = useRef<string | null>(null);

  const [directionFilter, setDirectionFilter] = useState<'ALL' | DirectionId>('ALL');
  const [horizonMode, setHorizonMode] = useState<'30M' | '60M'>('30M');
  const [hoverInfo, setHoverInfo] = useState<{
    track: DiagramTrainTrack;
    x: number;
    y: number;
  } | null>(null);

  const lineDef = LINES[lineId];
  const pastSec = horizonMode === '60M' ? 900 : 600;
  const futureSec = horizonMode === '60M' ? 2700 : 1200;

  useEffect(() => {
    setDirectionFilter('ALL');
  }, [lineId]);

  const propsRef = useRef({
    lineId,
    pastSec,
    futureSec,
    directionFilter,
    selection,
    getDiagramData,
  });
  propsRef.current = {
    lineId,
    pastSec,
    futureSec,
    directionFilter,
    selection,
    getDiagramData,
  };

  // High-DPI ResizeObserver
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const update = () => {
      const rect = wrap.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      viewportRef.current = { w, h, dpr };
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  // RAF loop (caches diagram snapshot ~6Hz while keeping hover pulse smooth at 60fps)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let cachedData: LineDiagramSnapshot | null = null;
    let lastFetchMs = 0;
    let lastKey = '';

    const frame = (now: number) => {
      rafId = window.requestAnimationFrame(frame);
      const { w, h, dpr } = viewportRef.current;
      if (w <= 10 || h <= 10) return;

      const p = propsRef.current;
      const cacheKey = `${p.lineId}:${p.pastSec}:${p.futureSec}`;
      if (!cachedData || cacheKey !== lastKey || now - lastFetchMs >= 180) {
        cachedData = p.getDiagramData(p.lineId, p.pastSec, p.futureSec);
        lastFetchMs = now;
        lastKey = cacheKey;
      }

      const selectedTrainId = p.selection.kind === 'TRAIN' ? p.selection.trainId : null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const res = renderMiniDiagram(ctx, w, h, cachedData, {
        directionFilter: p.directionFilter,
        selectedTrainId,
        hoveredTrainId: hoveredTrainIdRef.current,
        animTimeSec: now * 0.001,
      });
      hitTestRef.current = res.hitTest;
    };

    rafId = window.requestAnimationFrame(frame);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = hitTestRef.current(sx, sy);
    if (hit && hit.kind === 'TRAIN') {
      hoveredTrainIdRef.current = hit.track.trainId;
      e.currentTarget.style.cursor = 'pointer';
      setHoverInfo({ track: hit.track, x: sx, y: sy });
    } else if (hit && hit.kind === 'STATION') {
      hoveredTrainIdRef.current = null;
      e.currentTarget.style.cursor = 'pointer';
      setHoverInfo(null);
    } else {
      hoveredTrainIdRef.current = null;
      e.currentTarget.style.cursor = 'default';
      setHoverInfo(null);
    }
  };

  const handlePointerLeave = () => {
    hoveredTrainIdRef.current = null;
    setHoverInfo(null);
  };

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const hit = hitTestRef.current(e.clientX - rect.left, e.clientY - rect.top);
    if (!hit) return;
    if (hit.kind === 'TRAIN') {
      onSelect({ kind: 'TRAIN', trainId: hit.track.trainId });
    } else if (hit.kind === 'STATION') {
      onSelect({ kind: 'STATION', stationId: hit.stationId });
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const hit = hitTestRef.current(e.clientX - rect.left, e.clientY - rect.top);
    if (hit && hit.kind === 'STATION') {
      onOpenInterlocking(hit.stationId);
    }
  };

  return (
    <div className="atos-diagram-container">
      {/* Toolbar */}
      <div className="atos-diagram-toolbar">
        <div className="atos-diagram-lines">
          {LINE_ORDER.map((id) => {
            const l = LINES[id];
            const active = id === lineId;
            return (
              <button
                key={id}
                type="button"
                className={`atos-map-line-pill ${active ? 'is-active' : ''}`}
                onClick={() => onSelectLine(id)}
                title={l.nameJa}
                style={{
                  borderColor: active ? l.color : undefined,
                  backgroundColor: active ? `${l.color}28` : undefined,
                  color: active ? '#F8FAFC' : undefined,
                }}
              >
                <span
                  className="atos-map-line-badge"
                  style={{ backgroundColor: l.color, color: contrastFg(l.color) }}
                >
                  {id}
                </span>
                <span>{l.shortName}</span>
              </button>
            );
          })}
        </div>

        <div className="atos-diagram-controls">
          <div className="atos-seg-group" role="group" aria-label="方向フィルタ">
            <button
              type="button"
              className={`atos-seg-btn ${directionFilter === 'ALL' ? 'is-active' : ''}`}
              onClick={() => setDirectionFilter('ALL')}
            >
              両方向
            </button>
            {lineDef.directions.map((dir) => (
              <button
                key={dir}
                type="button"
                className={`atos-seg-btn ${directionFilter === dir ? 'is-active' : ''}`}
                onClick={() => setDirectionFilter(dir)}
              >
                {lineDef.directionLabels[dir] ?? dir}
              </button>
            ))}
          </div>

          <div className="atos-seg-group" role="group" aria-label="時間幅">
            <button
              type="button"
              className={`atos-seg-btn ${horizonMode === '30M' ? 'is-active' : ''}`}
              onClick={() => setHorizonMode('30M')}
            >
              30分
            </button>
            <button
              type="button"
              className={`atos-seg-btn ${horizonMode === '60M' ? 'is-active' : ''}`}
              onClick={() => setHorizonMode('60M')}
            >
              60分
            </button>
          </div>

          <button
            type="button"
            className="atos-btn atos-btn--xs"
            onClick={() => onSwitchView('LINE_STRIP')}
          >
            路線モニタ
          </button>
        </div>
      </div>

      {/* Canvas stage */}
      <div className="atos-diagram-stage" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="atos-diagram-canvas"
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
        />

        {hoverInfo && (
          <div
            className="atos-diagram-tooltip"
            style={{
              left: Math.min(Math.max(8, hoverInfo.x + 14), Math.max(8, viewportRef.current.w - 220)),
              top: Math.min(Math.max(8, hoverInfo.y - 12), Math.max(8, viewportRef.current.h - 90)),
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 800 }}>
              <span
                className="atos-line-code"
                style={{
                  backgroundColor: LINES[hoverInfo.track.lineId].color,
                  color: contrastFg(LINES[hoverInfo.track.lineId].color),
                }}
              >
                {hoverInfo.track.lineId}
              </span>
              <span className="tabular">{hoverInfo.track.trainNumber}</span>
              <span style={{ fontSize: 10, color: '#94A3B8' }}>
                {TRAIN_TYPE_JA[hoverInfo.track.trainType]}
              </span>
            </div>
            <div style={{ fontSize: 10, color: '#CBD5E1', marginTop: 3 }}>
              遅延: {hoverInfo.track.delayMin > 0 ? `+${hoverInfo.track.delayMin}分` : '定刻'}
              {' · '}
              {LINES[hoverInfo.track.lineId].directionLabels[hoverInfo.track.direction] ?? hoverInfo.track.direction}
            </div>
            {hoverInfo.track.shortTurnStationId && (
              <div style={{ fontSize: 10, color: '#7DD3FC', marginTop: 2 }}>
                折返予定: {STATIONS[hoverInfo.track.shortTurnStationId]?.nameJa ?? hoverInfo.track.shortTurnStationId}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Compact legend */}
      <div className="atos-diagram-legend">
        <span><i className="atos-diag-swatch is-solid" /> 実績スジ</span>
        <span><i className="atos-diag-swatch is-dashed" /> 予測スジ</span>
        <span><i className="atos-diag-swatch is-extra" /> 臨時列車</span>
        <span><i className="atos-diag-swatch is-band" /> 障害帯（停止予測）</span>
        <span><i className="atos-diag-swatch is-bunch" /> 団子予測（75秒以内）</span>
        <span style={{ marginLeft: 'auto', color: '#64748B' }}>
          クリック: 列車/駅選択 · 駅ダブルクリック: 電子連動盤
        </span>
      </div>
    </div>
  );
};

export default MiniDiagramView;
