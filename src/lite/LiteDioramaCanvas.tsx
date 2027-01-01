/**
 * TOKYO ATOS LITE — Bright Box-Garden Station Diorama Canvas
 * (src/lite/LiteDioramaCanvas.tsx)
 *
 * Accessible, lively Canvas 2D station & approach view inspired by classic ATC games:
 * - Dynamic sky (DAY / DUSK / DAWN / NIGHT) with clouds & Tokyo landmark silhouettes
 * - Raised JR platforms with yellow tactile blocks & station nameboard
 * - Commuter crowd dots reflecting real station crowd %
 * - Trackside 3-aspect signals, glowing route clearance highlights, weather particles
 * - Side-profile silver JR trains with authentic line stripes, doors & clickable status bubbles
 * - Bottom approach radar ribbon showing incoming & departing traffic
 */

import React, { useEffect, useRef } from 'react';
import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import type { LiteSnapshot, LiteTrainStrip } from './liteController';

export interface LiteDioramaCanvasProps {
  snapshot: LiteSnapshot;
  selectedTrainId: string | null;
  onSelectTrain: (trainId: string) => void;
}

interface HitRect {
  trainId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

function getSkyPalette(phase: LiteSnapshot['weatherPhase'], cond: string): {
  top: string;
  bottom: string;
  sun: string;
  isNight: boolean;
  cloud: string;
  skyline: string;
} {
  const gloomy = cond === 'RAIN' || cond === 'HEAVY_RAIN' || cond === 'STORM' || cond === 'CLOUDY';
  if (phase === 'NIGHT') {
    return {
      top: '#0f1c33',
      bottom: '#203659',
      sun: '#fef08a',
      isNight: true,
      cloud: 'rgba(148, 163, 184, 0.14)',
      skyline: '#16243d',
    };
  }
  if (phase === 'DUSK') {
    return {
      top: gloomy ? '#475569' : '#3b4c7a',
      bottom: gloomy ? '#94a3b8' : '#f59e6b',
      sun: '#fde68a',
      isNight: false,
      cloud: 'rgba(255, 237, 213, 0.5)',
      skyline: '#3b4258',
    };
  }
  if (phase === 'DAWN') {
    return {
      top: '#60a5fa',
      bottom: '#fce7d2',
      sun: '#fef9c3',
      isNight: false,
      cloud: 'rgba(255, 255, 255, 0.65)',
      skyline: '#64748b',
    };
  }
  // Bright daytime box-garden default
  return {
    top: gloomy ? '#64748b' : '#4fa3e8',
    bottom: gloomy ? '#cbd5e1' : '#d8f0ff',
    sun: '#fffbeb',
    isNight: false,
    cloud: gloomy ? 'rgba(226, 232, 240, 0.6)' : 'rgba(255, 255, 255, 0.85)',
    skyline: gloomy ? '#7b8aa0' : '#9cc2e3',
  };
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

function drawTrainSideProfile(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  strip: LiteTrainStrip,
  isSelected: boolean,
  isNight: boolean,
  tSec: number,
): HitRect {
  const goingRight = strip.direction === 'DOWN' || strip.direction === 'CW';
  const bodyY = y - h;

  // Soft ground shadow
  ctx.fillStyle = 'rgba(15, 23, 42, 0.25)';
  drawRoundedRect(ctx, x + 2, y - 3, w, 6, 3);
  ctx.fill();

  // Selection highlight halo
  if (isSelected) {
    ctx.strokeStyle = '#0ea5e9';
    ctx.lineWidth = 3;
    drawRoundedRect(ctx, x - 3, bodyY - 3, w + 6, h + 6, 7);
    ctx.stroke();
  }

  // Stainless steel silver body
  const grad = ctx.createLinearGradient(0, bodyY, 0, y);
  grad.addColorStop(0, '#f8fafc');
  grad.addColorStop(0.55, '#e2e8f0');
  grad.addColorStop(1, '#94a3b8');
  ctx.fillStyle = grad;
  drawRoundedRect(ctx, x, bodyY, w, h, 5);
  ctx.fill();

  ctx.strokeStyle = isSelected ? '#0284c7' : '#334155';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  // Authentic JR line stripe
  ctx.fillStyle = strip.lineColor;
  ctx.fillRect(x + 2, bodyY + h * 0.56, w - 4, 5.5);
  ctx.fillRect(x + 2, bodyY + 2, w - 4, 2.5);

  // Passenger windows + animated doors when BOARDING
  const winCount = 5;
  const pad = 12;
  const gap = (w - pad * 2) / winCount;
  const doorOpen = strip.phase === 'BOARDING' ? 0.5 + 0.5 * Math.sin(tSec * 2.5) : 0;
  for (let i = 0; i < winCount; i += 1) {
    const wx = x + pad + i * gap + 2;
    const ww = Math.max(8, gap - 6);
    if (i === 1 || i === 3) {
      // Door recess
      ctx.fillStyle = doorOpen > 0.2 ? '#334155' : '#cbd5e1';
      ctx.fillRect(wx, bodyY + 6, ww, h - 8);
      if (doorOpen > 0.2) {
        ctx.fillStyle = isNight ? '#fef3c7' : '#bae6fd';
        ctx.fillRect(wx + ww * 0.2, bodyY + 8, ww * 0.6, h - 14);
      } else {
        ctx.fillStyle = isNight ? '#fde68a' : '#38bdf8';
        ctx.fillRect(wx + 2, bodyY + 7, ww - 4, 7);
      }
    } else {
      ctx.fillStyle = isNight ? '#fef08a' : '#1e3a5f';
      drawRoundedRect(ctx, wx, bodyY + 6, ww, 8.5, 2);
      ctx.fill();
    }
  }

  // Headlight / taillight
  const frontX = goingRight ? x + w - 2 : x;
  const rearX = goingRight ? x : x + w - 2;
  ctx.fillStyle = '#fef08a';
  ctx.fillRect(frontX - 1, bodyY + h - 8, 4, 4);
  ctx.fillStyle = '#ef4444';
  ctx.fillRect(rearX - 1, bodyY + h - 8, 3, 3);

  // Floating ATC status bubble above train
  const bubbleLabel =
    strip.phase === 'WAIT_DEPART'
      ? `${strip.trainNumber} 発車OK!`
      : strip.phase === 'WAIT_APPROACH'
        ? `${strip.trainNumber} 進入待ち`
        : strip.phase === 'SAFETY_WAIT'
          ? `🔒 ${strip.trainNumber} 確認中`
          : strip.phase === 'BOARDING'
            ? `${strip.trainNumber} 乗降中`
            : strip.trainNumber;

  const bubbleBg =
    strip.phase === 'WAIT_DEPART'
      ? '#059669'
      : strip.phase === 'WAIT_APPROACH'
        ? '#0284c7'
        : strip.phase === 'SAFETY_WAIT'
          ? '#b91c1c'
          : '#334155';

  ctx.font = '800 10.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
  const tw = ctx.measureText(bubbleLabel).width + 14;
  const bx = Math.max(4, x + w * 0.5 - tw * 0.5);
  const pulseLift =
    strip.phase === 'WAIT_DEPART' || strip.phase === 'WAIT_APPROACH'
      ? Math.sin(tSec * 5.2) * 2.2
      : 0;
  const by = bodyY - 24 + pulseLift;

  ctx.fillStyle = bubbleBg;
  drawRoundedRect(ctx, bx, by, tw, 18, 9);
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(bubbleLabel, bx + tw * 0.5, by + 9.5);

  return {
    trainId: strip.trainId,
    x: Math.min(x, bx),
    y: by,
    w: Math.max(w, tw),
    h: y - by + 4,
  };
}

export const LiteDioramaCanvas: React.FC<LiteDioramaCanvasProps> = ({
  snapshot,
  selectedTrainId,
  onSelectTrain,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const hitsRef = useRef<HitRect[]>([]);
  const snapRef = useRef(snapshot);
  const selRef = useRef(selectedTrainId);
  snapRef.current = snapshot;
  selRef.current = selectedTrainId;

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const update = () => {
      const rect = wrap.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeRef.current = { w, h, dpr };
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    const render = (now: number) => {
      rafId = window.requestAnimationFrame(render);
      const { w, h, dpr } = sizeRef.current;
      if (w < 40 || h < 40) return;

      const tSec = now * 0.001;
      const snap = snapRef.current;
      const selId = selRef.current;
      const sky = getSkyPalette(snap.weatherPhase, snap.weatherCondition);
      const isRaining =
        snap.weatherCondition === 'RAIN' ||
        snap.weatherCondition === 'HEAVY_RAIN' ||
        snap.weatherCondition === 'STORM';

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // 1) Sky & Horizon
      const skyH = Math.round(h * 0.25);
      const skyGrad = ctx.createLinearGradient(0, 0, 0, skyH);
      skyGrad.addColorStop(0, sky.top);
      skyGrad.addColorStop(1, sky.bottom);
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, w, skyH);

      // Sun / Moon
      ctx.fillStyle = sky.sun;
      ctx.beginPath();
      ctx.arc(w - 78, skyH * 0.34, 18, 0, Math.PI * 2);
      ctx.fill();

      // Drifting soft clouds
      ctx.fillStyle = sky.cloud;
      for (let i = 0; i < 4; i += 1) {
        const cx = ((i * (w / 3.5) + tSec * (8 + i * 3)) % (w + 180)) - 90;
        const cy = 22 + (i % 2) * 18;
        ctx.beginPath();
        ctx.arc(cx, cy, 18, 0, Math.PI * 2);
        ctx.arc(cx + 18, cy - 6, 22, 0, Math.PI * 2);
        ctx.arc(cx + 38, cy, 16, 0, Math.PI * 2);
        ctx.fill();
      }

      // Tokyo skyline silhouette tailored to station character
      ctx.fillStyle = sky.skyline;
      const bCount = Math.ceil(w / 46);
      for (let i = 0; i < bCount; i += 1) {
        const bw = 34 + ((i * 17) % 24);
        const bh =
          snap.stage.focusStationId === 'shinjuku'
            ? 28 + ((i * 29) % 58)
            : snap.stage.focusStationId === 'tokyo'
              ? 26 + ((i * 19) % 44)
              : 20 + ((i * 23) % 38);
        const bx = i * 46 - 4;
        ctx.fillRect(bx, skyH - bh, bw, bh);
        if (sky.isNight) {
          ctx.fillStyle = 'rgba(254, 240, 138, 0.35)';
          for (let wy = skyH - bh + 6; wy < skyH - 6; wy += 9) {
            ctx.fillRect(bx + 5, wy, 4, 4);
            ctx.fillRect(bx + 14, wy, 4, 4);
          }
          ctx.fillStyle = sky.skyline;
        }
      }

      // 2) Ground Ballast & Station Yard (middle 60%)
      const yardTop = skyH;
      const stripBarH = 74;
      const yardH = Math.max(120, h - yardTop - stripBarH);
      const yardGrad = ctx.createLinearGradient(0, yardTop, 0, yardTop + yardH);
      yardGrad.addColorStop(0, sky.isNight ? '#1e293b' : '#cbd5e1');
      yardGrad.addColorStop(1, sky.isNight ? '#0f172a' : '#b8c4d1');
      ctx.fillStyle = yardGrad;
      ctx.fillRect(0, yardTop, w, yardH);

      // Iconic JR Station Nameboard centered at top of yard
      const stDef = STATIONS[snap.stage.focusStationId];
      const boardW = 198;
      const boardH = 38;
      const boardX = w * 0.5 - boardW * 0.5;
      const boardY = yardTop + 8;
      ctx.fillStyle = '#ffffff';
      drawRoundedRect(ctx, boardX, boardY, boardW, boardH, 4);
      ctx.fill();
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // JR accent color band across bottom of nameboard
      const primaryColor = LINES[snap.stage.focusLineIds[0]]?.color ?? '#10b981';
      ctx.fillStyle = primaryColor;
      ctx.fillRect(boardX + 2, boardY + boardH - 8, boardW - 4, 6);

      ctx.fillStyle = '#0f172a';
      ctx.font = '900 15px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(stDef?.nameJa ?? snap.focusStationName, boardX + boardW * 0.5, boardY + 13);
      ctx.font = '600 9px system-ui, sans-serif';
      ctx.fillStyle = '#475569';
      ctx.fillText(
        `${stDef?.nameEn ?? ''} · 混雑 ${snap.focusStationCrowdPct}%`,
        boardX + boardW * 0.5,
        boardY + 25,
      );

      // Crowd badge glow if restricted
      if (snap.focusStationRestricted) {
        ctx.fillStyle = '#dc2626';
        drawRoundedRect(ctx, boardX + boardW + 8, boardY + 7, 74, 22, 4);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 10px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
        ctx.fillText('入場規制中!', boardX + boardW + 45, boardY + 18);
      }

      // 3) Render 4 horizontal tracks representing active station platforms
      const laneCount = 4;
      const laneAreaTop = boardY + boardH + 20;
      const laneAreaH = Math.max(90, yardTop + yardH - laneAreaTop - 10);
      const laneH = laneAreaH / laneCount;

      const platLeft = w * 0.28;
      const platW = w * 0.44;

      // Distribute visible trains across the 4 lanes deterministically by hash/order
      const laneTrains: Array<LiteTrainStrip | null> = [null, null, null, null];
      for (let i = 0; i < Math.min(snap.strips.length, laneCount * 2); i += 1) {
        const s = snap.strips[i];
        const lanePref = i % laneCount;
        if (!laneTrains[lanePref]) {
          laneTrains[lanePref] = s;
        }
      }

      const crowdDotsPerPlat = Math.min(26, Math.max(3, Math.round(snap.focusStationCrowdPct / 4)));
      const hits: HitRect[] = [];

      for (let lane = 0; lane < laneCount; lane += 1) {
        const railY = laneAreaTop + (lane + 0.72) * laneH;
        const trainStrip = laneTrains[lane];

        // Raised JR Platform Deck behind rail
        const deckY = railY - Math.min(34, laneH * 0.44);
        const deckH = 14;
        ctx.fillStyle = sky.isNight ? '#334155' : '#e2e8f0';
        ctx.fillRect(platLeft, deckY, platW, deckH);
        // Yellow tactile block edge (点字ブロック)
        ctx.fillStyle = '#eab308';
        ctx.fillRect(platLeft, deckY + deckH - 3, platW, 3);

        // Animated waiting commuter dots on platform
        for (let p = 0; p < crowdDotsPerPlat; p += 1) {
          const px = platLeft + 10 + ((p * 23 + lane * 13) % Math.max(20, platW - 20));
          const bob = Math.sin(tSec * 2.2 + p * 0.9 + lane) * 0.8;
          ctx.fillStyle =
            snap.focusStationCrowdPct >= 80
              ? '#dc2626'
              : snap.focusStationCrowdPct >= 55
                ? '#d97706'
                : p % 3 === 0
                  ? '#0284c7'
                  : p % 3 === 1
                    ? '#475569'
                    : '#10b981';
          ctx.beginPath();
          ctx.arc(px, deckY + 5 + bob, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }

        // Sleepers
        ctx.fillStyle = sky.isNight ? '#0f172a' : '#64748b';
        for (let sx = 0; sx < w; sx += 18) {
          ctx.fillRect(sx, railY - 2, 6, 8);
        }

        // Glowing route clearance ribbon if train on lane is cleared!
        if (trainStrip && (trainStrip.phase === 'DEPARTED' || trainStrip.phase === 'INBOUND')) {
          ctx.fillStyle = 'rgba(16, 185, 129, 0.25)';
          ctx.fillRect(0, railY - 4, w, 10);
        }

        // Steel rails
        ctx.fillStyle = '#475569';
        ctx.fillRect(0, railY - 1, w, 2);
        ctx.fillRect(0, railY + 3, w, 2);

        // Platform number chip on left edge
        const rawChip = trainStrip ? trainStrip.assignedPlatformLabel : `${lane + 1}番線`;
        const chipLabel = rawChip.replace(/\s*[（(].*$/, '').trim() || `${lane + 1}番線`;
        ctx.font = '700 9.5px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
        const chipW = Math.max(48, Math.ceil(ctx.measureText(chipLabel).width) + 14);
        ctx.fillStyle = sky.isNight ? '#0f172a' : '#1e293b';
        drawRoundedRect(ctx, 8, railY - 15, chipW, 17, 3);
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(chipLabel, 8 + chipW * 0.5, railY - 6.5);

        // 3-aspect Trackside signal mast on right of platform
        const sigX = platLeft + platW + 16;
        const sigY = railY - 30;
        ctx.fillStyle = '#334155';
        ctx.fillRect(sigX + 4, sigY + 14, 3, 18);
        drawRoundedRect(ctx, sigX, sigY, 11, 20, 3);
        ctx.fill();
        const sigAspect =
          trainStrip?.phase === 'SAFETY_WAIT' || trainStrip?.phase === 'WAIT_DEPART'
            ? 'R'
            : trainStrip?.phase === 'WAIT_APPROACH' || trainStrip?.phase === 'BOARDING'
              ? 'Y'
              : 'G';
        ctx.fillStyle = sigAspect === 'G' ? '#22c55e' : '#1e293b';
        ctx.beginPath(); ctx.arc(sigX + 5.5, sigY + 5, 2.5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = sigAspect === 'Y' ? '#eab308' : '#1e293b';
        ctx.beginPath(); ctx.arc(sigX + 5.5, sigY + 10.5, 2.5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = sigAspect === 'R' ? '#ef4444' : '#1e293b';
        ctx.beginPath(); ctx.arc(sigX + 5.5, sigY + 16, 2.5, 0, Math.PI * 2); ctx.fill();

        // Draw JR Train on this lane
        if (trainStrip) {
          const trainW = Math.min(182, Math.max(118, w * 0.24));
          const trainH = 26;
          let tx = platLeft + platW * 0.5 - trainW * 0.5;
          if (trainStrip.phase === 'INBOUND') {
            tx = 40 + (platLeft - 40) * Math.min(1, trainStrip.progressRatio * 2.2);
          } else if (trainStrip.phase === 'WAIT_APPROACH') {
            tx = platLeft - trainW - 22;
          } else if (trainStrip.phase === 'DEPARTED') {
            tx = platLeft + platW + 28;
          }
          const rect = drawTrainSideProfile(
            ctx,
            tx,
            railY + 2,
            trainW,
            trainH,
            trainStrip,
            trainStrip.trainId === selId,
            sky.isNight,
            tSec,
          );
          hits.push(rect);
        }
      }

      hitsRef.current = hits;

      // Rain particles overlay
      if (isRaining) {
        ctx.strokeStyle = 'rgba(191, 219, 254, 0.45)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        const drops = snap.weatherCondition === 'STORM' ? 68 : 38;
        for (let i = 0; i < drops; i += 1) {
          const rx = ((i * 53 + tSec * (snap.windSpeedMs * 12 + 80)) % (w + 60)) - 30;
          const ry = ((i * 37 + tSec * 360) % (yardTop + yardH));
          ctx.moveTo(rx, ry);
          ctx.lineTo(rx - 7, ry + 18);
        }
        ctx.stroke();
      }

      // 4) Bottom Approach Context Radar Strip
      const barY = h - stripBarH;
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, barY, w, stripBarH);
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, barY);
      ctx.lineTo(w, barY);
      ctx.stroke();

      const trackLineY = barY + 42;
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(36, trackLineY);
      ctx.lineTo(w - 36, trackLineY);
      ctx.stroke();

      // Center station marker on radar
      ctx.fillStyle = primaryColor;
      ctx.beginPath();
      ctx.arc(w * 0.5, trackLineY, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '700 10px "Hiragino Sans", "Noto Sans JP", system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('← 接近エリア（進入許可待ち）', 18, barY + 18);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(snap.focusStationName, w * 0.5, barY + 18);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText('出発方面 →', w - 18, barY + 18);

      // Moving dots on bottom radar strip
      for (const s of snap.strips) {
        const rx = 44 + (w - 88) * Math.max(0.02, Math.min(0.98, s.progressRatio));
        ctx.fillStyle = s.lineColor;
        ctx.beginPath();
        ctx.arc(rx, trackLineY, s.trainId === selId ? 6.5 : 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = s.trainId === selId ? '#ffffff' : '#0f172a';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = '#e2e8f0';
        ctx.font = '700 9px ui-monospace, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(s.trainNumber, rx, trackLineY + 18);
      }
    };

    rafId = window.requestAnimationFrame(render);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const found = [...hitsRef.current].reverse().find(
      (hr) => sx >= hr.x && sx <= hr.x + hr.w && sy >= hr.y && sy <= hr.y + hr.h,
    );
    if (found) {
      onSelectTrain(found.trainId);
    }
  };

  return (
    <div className="atos-lite-diorama-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="atos-lite-diorama-canvas"
        onClick={handleClick}
        title="列車をクリックすると右のカードを選択します"
      />
    </div>
  );
};

export default LiteDioramaCanvas;
