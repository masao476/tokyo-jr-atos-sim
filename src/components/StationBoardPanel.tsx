/**
 * TOKYO ATOS-23 — JR East ATOS LED Departure Board (発車標)
 * (src/components/StationBoardPanel.tsx)
 *
 * Authentic matte black LED departure indicator grouped by platform, showing next 2-3
 * departures with line bar, train type badge, scheduled time, destination, car count,
 * delay badge, and blinking approaching / held messages.
 */

import React, { useMemo } from 'react';
import type {
  DepartureStatus,
  LineId,
  StationCrowdState,
  StationDepartureEntry,
  TrainType,
} from '../sim/types';
import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';

export interface StationBoardPanelProps {
  stationId: string;
  departures: StationDepartureEntry[];
  timestampStr: string;
  onSelectTrain?: (trainId: string) => void;
  onOpenInterlocking?: (stationId: string) => void;
  stationCrowd?: StationCrowdState | null;
}

const BOARD_STYLES = `
@keyframes atos-board-blink {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0.25; }
}
@keyframes atos-board-crowd-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
.atos-board-status--approaching {
  animation: atos-board-blink 1.15s steps(1, end) infinite;
}
.atos-board-status--held {
  animation: atos-board-blink 0.9s steps(1, end) infinite;
}
.atos-board-crowd-fill--critical,
.atos-board-restriction-dot {
  animation: atos-board-crowd-pulse 1.05s ease-in-out infinite;
}
.atos-board-row:hover {
  background-color: #111923 !important;
}
.atos-board-delay,
.atos-board-status {
  flex-shrink: 0;
  white-space: nowrap;
}
.atos-board-open-il:hover {
  background-color: #1B2A3B !important;
  border-color: #475569 !important;
}
`;

interface TrainTypeStyle {
  label: string;
  bg: string;
  border: string;
  color: string;
}

const TRAIN_TYPE_STYLES: Record<TrainType, TrainTypeStyle> = {
  LOCAL: {
    label: '各停',
    bg: '#102A18',
    border: '#22C55E',
    color: '#DCFCE7',
  },
  RAPID: {
    label: '快速',
    bg: '#0E3161',
    border: '#3B82F6',
    color: '#EFF6FF',
  },
  SPECIAL_RAPID: {
    label: '特快',
    bg: '#7C2D12',
    border: '#FB923C',
    color: '#FFEDD5',
  },
  COMMUTER_RAPID: {
    label: '通快',
    bg: '#064E3B',
    border: '#34D399',
    color: '#ECFDF5',
  },
  LIMITED_EXPRESS: {
    label: '特急',
    bg: '#7F1D1D',
    border: '#FACC15',
    color: '#FEF08A',
  },
  OUT_OF_SERVICE: {
    label: '回送',
    bg: '#1E293B',
    border: '#64748B',
    color: '#CBD5E1',
  },
};

function getStatusMeta(status: DepartureStatus): {
  label: string;
  color: string;
  className: string;
} {
  switch (status) {
    case 'APPROACHING':
      return {
        label: 'まもなく電車が参ります',
        color: '#FDE047',
        className: 'atos-board-status atos-board-status--approaching',
      };
    case 'BOARDING':
      return {
        label: '停車中',
        color: '#4ADE80',
        className: 'atos-board-status atos-board-status--boarding',
      };
    case 'DEPARTING':
      return {
        label: '発車中',
        color: '#FB923C',
        className: 'atos-board-status atos-board-status--departing',
      };
    case 'HELD':
      return {
        label: '運転抑止中',
        color: '#FCA5A5',
        className: 'atos-board-status atos-board-status--held',
      };
    case 'DELAYED':
      return {
        label: '遅延あり',
        color: '#FBBF24',
        className: 'atos-board-status atos-board-status--delayed',
      };
    case 'CANCELLED':
      return {
        label: '運休',
        color: '#F87171',
        className: 'atos-board-status atos-board-status--cancelled',
      };
    default:
      return {
        label: '定刻',
        color: '#4ADE80',
        className: 'atos-board-status atos-board-status--ontime',
      };
  }
}

function getLineColor(lineId: LineId): string {
  return LINES[lineId]?.color ?? '#64748B';
}

type CrowdTone = 'normal' | 'busy' | 'critical';

interface CrowdVisualMeta {
  pct: number;
  barPct: number;
  waitingStr: string;
  peakPct: number;
  tone: CrowdTone;
  fillColor: string;
  textColor: string;
  bgColor: string;
  borderColor: string;
  tooltip: string;
}

function getCrowdVisualMeta(crowd: StationCrowdState): CrowdVisualMeta {
  const pct = Math.max(0, Math.round(crowd.crowdPct));
  const barPct = Math.min(100, pct);
  const waitingCount = Math.max(0, Math.round(crowd.waitingPassengers));
  const waitingStr = waitingCount.toLocaleString('ja-JP');
  const capacityStr = Math.max(0, Math.round(crowd.capacity)).toLocaleString('ja-JP');
  const peakPct = Math.max(0, Math.round(crowd.peakCrowdPct));
  const isCritical =
    crowd.entryRestricted ||
    crowd.level === 'CRITICAL' ||
    crowd.level === 'RESTRICTED' ||
    pct >= 80;
  const isBusy = !isCritical && pct >= 55;

  const tone: CrowdTone = isCritical ? 'critical' : isBusy ? 'busy' : 'normal';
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
    peakPct,
    tone,
    fillColor,
    textColor,
    bgColor,
    borderColor,
    tooltip,
  };
}

interface PlatformGroup {
  platformLabel: string;
  entries: StationDepartureEntry[];
}

export function StationBoardPanel({
  stationId,
  departures,
  timestampStr,
  onSelectTrain,
  onOpenInterlocking,
  stationCrowd = null,
}: StationBoardPanelProps): React.ReactElement {
  const station = STATIONS[stationId];
  const isJunction = Boolean(station?.isJunction || stationId === 'hebikubo-jn');
  const crowdMeta = !isJunction && stationCrowd ? getCrowdVisualMeta(stationCrowd) : null;
  const isEntryRestricted = Boolean(!isJunction && stationCrowd?.entryRestricted);

  const platformGroups = useMemo<PlatformGroup[]>(() => {
    const map = new Map<string, StationDepartureEntry[]>();
    for (const entry of departures) {
      const existing = map.get(entry.platformLabel);
      if (existing) {
        existing.push(entry);
      } else {
        map.set(entry.platformLabel, [entry]);
      }
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b, 'ja', { numeric: true }))
      .map(([platformLabel, entries]) => ({
        platformLabel,
        entries: entries.slice(0, 3),
      }));
  }, [departures]);

  const stationNumbers = station
    ? (Object.entries(station.numbers) as Array<[LineId, string]>)
    : [];

  return (
    <section
      className="atos-board-panel"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        width: '100%',
        backgroundColor: '#0E1319',
        color: '#E2E8F0',
        border: '1px solid #263140',
        borderRadius: 6,
        padding: 7,
        boxSizing: 'border-box',
        fontFamily:
          '"JetBrains Mono", "SFMono-Regular", Consolas, "BIZ UDGothic", "Meiryo", monospace',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <style>{BOARD_STYLES}</style>

      {/* Station Header Bar */}
      <header
        className="atos-board-header"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          backgroundColor: '#0B1016',
          border: '1px solid #1E293B',
          borderLeft: isEntryRestricted ? '4px solid #EF4444' : '4px solid #22C55E',
          borderRadius: 4,
          padding: '7px 10px',
        }}
      >
        <div
          className="atos-board-title-group"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
            <span
              className="atos-board-station-ja"
              style={{ fontSize: 16, fontWeight: 700, color: '#F8FAFC', letterSpacing: '0.04em' }}
            >
              {station?.nameJa ?? stationId}
            </span>
            {station?.nameEn && (
              <span
                className="atos-board-station-en"
                style={{ fontSize: 10, color: '#94A3B8', letterSpacing: '0.03em' }}
              >
                {`${station.nameEn} · ${station.ward}`}
              </span>
            )}
          </div>

          {stationNumbers.length > 0 && (
            <div
              className="atos-board-numbers"
              style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4 }}
            >
              {stationNumbers.map(([lineId, code]) => (
                <span
                  key={lineId}
                  className="atos-board-num-badge"
                  style={{
                    display: 'inline-block',
                    padding: '2px 5px',
                    fontSize: 10,
                    fontWeight: 700,
                    color: '#F8FAFC',
                    backgroundColor: '#0B1016',
                    border: `2px solid ${getLineColor(lineId)}`,
                    borderRadius: 3,
                    lineHeight: 1.15,
                  }}
                >
                  {code}
                </span>
              ))}
            </div>
          )}

          <span
            className="atos-board-subtitle"
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: '#94A3B8',
              padding: '2px 5px',
              borderRadius: 2,
              backgroundColor: '#131A22',
              border: '1px solid #243040',
            }}
          >
            ATOS LED発車標
          </span>
        </div>

        {crowdMeta && (
          <div
            className={`atos-board-crowd atos-board-crowd--${crowdMeta.tone}${
              isEntryRestricted ? ' atos-board-crowd--restricted' : ''
            }`}
            title={crowdMeta.tooltip}
            aria-label={`ホーム混雑 ${crowdMeta.pct}% 滞留 約${crowdMeta.waitingStr}人${
              isEntryRestricted ? ' 入場規制中' : ''
            }`}
            style={{
              display: 'inline-flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 6,
              padding: '3px 7px',
              backgroundColor: crowdMeta.bgColor,
              border: `1px solid ${crowdMeta.borderColor}`,
              borderRadius: 3,
              lineHeight: 1.15,
              maxWidth: '100%',
              boxSizing: 'border-box',
            }}
          >
            <span
              className="atos-board-crowd-label"
              style={{ fontSize: 9.5, fontWeight: 700, color: '#94A3B8', whiteSpace: 'nowrap' }}
            >
              ホーム混雑
            </span>
            <span
              className="atos-board-crowd-bar"
              aria-hidden="true"
              style={{
                position: 'relative',
                width: 56,
                height: 6,
                borderRadius: 2,
                backgroundColor: '#0F161F',
                border: '1px solid #243040',
                overflow: 'hidden',
                flexShrink: 0,
              }}
            >
              <span
                className={`atos-board-crowd-fill atos-board-crowd-fill--${crowdMeta.tone}`}
                style={{
                  display: 'block',
                  width: `${crowdMeta.barPct}%`,
                  height: '100%',
                  backgroundColor: crowdMeta.fillColor,
                  transition: 'width 260ms ease, background-color 200ms ease',
                }}
              />
            </span>
            <span
              className="atos-board-crowd-pct"
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                color: crowdMeta.textColor,
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              }}
            >
              {`混雑 ${crowdMeta.pct}%`}
            </span>
            <span
              className="atos-board-crowd-waiting"
              style={{
                fontSize: 9.5,
                color: '#94A3B8',
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              }}
            >
              {`滞留 約${crowdMeta.waitingStr}人`}
            </span>
            {isEntryRestricted && (
              <span
                className="atos-board-crowd-badge"
                style={{
                  display: 'inline-block',
                  padding: '1px 5px',
                  fontSize: 9.5,
                  fontWeight: 800,
                  color: '#FEE2E2',
                  backgroundColor: '#7F1D1D',
                  border: '1px solid #EF4444',
                  borderRadius: 2,
                  whiteSpace: 'nowrap',
                  letterSpacing: '0.03em',
                }}
              >
                入場規制中
              </span>
            )}
          </div>
        )}

        <div
          className="atos-board-header-right"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
        >
          <span
            className="atos-board-clock"
            aria-label="現在時刻"
            style={{
              fontSize: 14,
              fontWeight: 700,
              color: '#FBBF24',
              backgroundColor: '#050709',
              border: '1px solid #263140',
              borderRadius: 3,
              padding: '3px 8px',
              letterSpacing: '0.06em',
            }}
          >
            {timestampStr}
          </span>
          {onOpenInterlocking && (
            <button
              type="button"
              className="atos-board-open-il"
              onClick={() => onOpenInterlocking(stationId)}
              style={{
                padding: '4px 9px',
                fontSize: 11,
                fontWeight: 700,
                color: '#E2E8F0',
                backgroundColor: '#131E2B',
                border: '1px solid #334155',
                borderRadius: 4,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              連動盤を開く
            </button>
          )}
        </div>
      </header>

      {/* Body: Empty States or Platform LED Boards */}
      {isJunction ? (
        <div
          className="atos-board-empty atos-board-empty--junction"
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            padding: '28px 16px',
            backgroundColor: '#050709',
            border: '1px solid #3F3214',
            borderRadius: 4,
            textAlign: 'center',
          }}
        >
          <span style={{ fontSize: 14, fontWeight: 700, color: '#FCD34D' }}>
            信号場：旅客取扱なし
          </span>
          <span style={{ fontSize: 11, color: '#94A3B8' }}>
            {`${station?.nameJa ?? '蛇窪信号場'}には旅客ホームがありません。連動盤から平面交差・優先制御を行ってください。`}
          </span>
        </div>
      ) : platformGroups.length === 0 ? (
        <div
          className="atos-board-empty"
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            padding: '28px 16px',
            backgroundColor: '#050709',
            border: '1px solid #1E293B',
            borderRadius: 4,
            textAlign: 'center',
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 700, color: '#94A3B8' }}>
            発車予定列車なし
          </span>
          <span style={{ fontSize: 11, color: '#64748B' }}>
            現在この駅の発車予定データはありません。
          </span>
        </div>
      ) : (
        <div
          className="atos-board-groups"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
            gap: 6,
          }}
        >
          {platformGroups.map((group) => {
            const firstLineColor = group.entries[0]
              ? getLineColor(group.entries[0].lineId)
              : '#64748B';
            const approachingEntry = group.entries.find((e) => e.status === 'APPROACHING');
            const heldEntry = group.entries.find((e) => e.status === 'HELD');
            const activeNotice = heldEntry
              ? {
                  text: `運転抑止中 (${heldEntry.trainNumber} ${heldEntry.destinationName}行)`,
                  color: '#FCA5A5',
                  className: 'atos-board-status atos-board-status--held',
                  bg: '#2A0F12',
                  border: '#7F1D1D',
                }
              : approachingEntry
                ? {
                    text: `まもなく電車が参ります (${approachingEntry.destinationName}行 / ${approachingEntry.carCount}両)`,
                    color: '#FDE047',
                    className: 'atos-board-status atos-board-status--approaching',
                    bg: '#221C06',
                    border: '#854D0E',
                  }
                : null;

            return (
              <div
                key={group.platformLabel}
                className="atos-board-platform"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  minWidth: 0,
                  backgroundColor: '#050709',
                  border: '1px solid #263140',
                  borderRadius: 4,
                  overflow: 'hidden',
                }}
              >
                {/* Platform Header */}
                <div
                  className="atos-board-platform-head"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    minWidth: 0,
                    padding: '4px 6px',
                    backgroundColor: '#111822',
                    borderBottom: '1px solid #243040',
                    borderLeft: `4px solid ${firstLineColor}`,
                  }}
                >
                  <span
                    className="atos-board-platform-label"
                    style={{
                      fontSize: 11.5,
                      fontWeight: 700,
                      color: '#F1F5F9',
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {group.platformLabel}
                  </span>
                  <span style={{ fontSize: 9, color: '#64748B', flexShrink: 0, whiteSpace: 'nowrap' }}>
                    種別 / 時刻 / 行先 / 両数 / 遅延
                  </span>
                </div>

                {/* LED Matrix Rows (next 2-3 departures) */}
                <div className="atos-board-rows" style={{ display: 'flex', flexDirection: 'column' }}>
                  {group.entries.map((entry, idx) => {
                    const lineColor = getLineColor(entry.lineId);
                    const typeStyle =
                      TRAIN_TYPE_STYLES[entry.trainType] ?? TRAIN_TYPE_STYLES.LOCAL;
                    const statusMeta = getStatusMeta(entry.status);
                    const isCancelled = entry.status === 'CANCELLED';
                    const isDelayed = entry.delayMin > 0 && !isCancelled;
                    const isSevereDelay = entry.delayMin >= 5 && !isCancelled;
                    const clickable = Boolean(onSelectTrain);

                    return (
                      <div
                        key={`${entry.platformId}-${entry.trainId}-${idx}`}
                        className={`atos-board-row${isCancelled ? ' atos-board-row--cancelled' : ''}`}
                        role={clickable ? 'button' : undefined}
                        tabIndex={clickable ? 0 : undefined}
                        onClick={clickable ? () => onSelectTrain?.(entry.trainId) : undefined}
                        onKeyDown={
                          clickable
                            ? (e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  onSelectTrain?.(entry.trainId);
                                }
                              }
                            : undefined
                        }
                        style={{
                          display: 'grid',
                          gridTemplateColumns:
                            '3px 32px minmax(38px, max-content) minmax(0, 1fr) 26px minmax(42px, max-content) minmax(42px, max-content)',
                          alignItems: 'center',
                          gap: 4,
                          minWidth: 0,
                          padding: '5px 5px 5px 3px',
                          backgroundColor: '#050709',
                          borderBottom:
                            idx < group.entries.length - 1 ? '1px solid #161F2A' : 'none',
                          cursor: clickable ? 'pointer' : 'default',
                        }}
                      >
                        {/* Line Color Bar */}
                        <span
                          className="atos-board-line-bar"
                          title={LINES[entry.lineId]?.nameJa ?? entry.lineId}
                          style={{
                            width: 3,
                            height: 20,
                            borderRadius: 1,
                            backgroundColor: lineColor,
                            display: 'inline-block',
                          }}
                        />

                        {/* Train Type Badge */}
                        <span
                          className={`atos-board-type atos-board-type--${entry.trainType.toLowerCase()}`}
                          style={{
                            display: 'inline-block',
                            textAlign: 'center',
                            padding: '1px 2px',
                            fontSize: 9.5,
                            fontWeight: 700,
                            lineHeight: 1.15,
                            backgroundColor: typeStyle.bg,
                            border: `1px solid ${typeStyle.border}`,
                            color: typeStyle.color,
                            borderRadius: 2,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {typeStyle.label}
                        </span>

                        {/* Scheduled Time */}
                        <span
                          className="atos-board-time"
                          style={{
                            fontSize: 12,
                            fontWeight: 700,
                            color: isCancelled ? '#64748B' : '#4ADE80',
                            textDecoration: isCancelled ? 'line-through' : 'none',
                            letterSpacing: '0.01em',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {entry.scheduledTimeStr}
                        </span>

                        {/* Destination + micro line/train code */}
                        <div
                          className="atos-board-dest-wrap"
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            minWidth: 0,
                            overflow: 'hidden',
                            lineHeight: 1.15,
                          }}
                        >
                          <span
                            className="atos-board-dest"
                            style={{
                              fontSize: 12,
                              fontWeight: 700,
                              color: isCancelled ? '#64748B' : '#FB923C',
                              textDecoration: isCancelled ? 'line-through' : 'none',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {entry.destinationName}
                          </span>
                          <span
                            style={{
                              fontSize: 8.5,
                              color: '#64748B',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {`${LINES[entry.lineId]?.shortName ?? entry.lineId} ${entry.trainNumber}`}
                          </span>
                        </div>

                        {/* Car Count */}
                        <span
                          className="atos-board-cars"
                          style={{
                            fontSize: 9.5,
                            fontWeight: 600,
                            color: '#CBD5E1',
                            textAlign: 'right',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {`${entry.carCount}両`}
                        </span>

                        {/* Delay Badge */}
                        <span
                          className={`atos-board-delay${isDelayed ? ' atos-board-delay--late' : ''}`}
                          style={{
                            fontSize: 9.5,
                            fontWeight: 700,
                            padding: '1px 3px',
                            borderRadius: 2,
                            textAlign: 'center',
                            whiteSpace: 'nowrap',
                            flexShrink: 0,
                            color: isCancelled
                              ? '#FCA5A5'
                              : isSevereDelay
                                ? '#FEE2E2'
                                : isDelayed
                                  ? '#FDE047'
                                  : '#4ADE80',
                            backgroundColor: isCancelled
                              ? '#3A1114'
                              : isSevereDelay
                                ? '#7F1D1D'
                                : isDelayed
                                  ? '#2E2105'
                                  : '#0B2415',
                            border: isCancelled
                              ? '1px solid #991B1B'
                              : isSevereDelay
                                ? '1px solid #EF4444'
                                : isDelayed
                                  ? '1px solid #B45309'
                                  : '1px solid #166534',
                          }}
                        >
                          {isCancelled
                            ? '運休'
                            : isDelayed
                              ? `遅+${entry.delayMin}分`
                              : '定刻'}
                        </span>

                        {/* Status Tag */}
                        <span
                          className={statusMeta.className}
                          style={{
                            fontSize: 9.5,
                            fontWeight: 700,
                            color: statusMeta.color,
                            whiteSpace: 'nowrap',
                            flexShrink: 0,
                            textAlign: 'right',
                          }}
                        >
                          {entry.status === 'APPROACHING'
                            ? '接近'
                            : entry.status === 'HELD'
                              ? '抑止'
                              : entry.status === 'ON_TIME'
                                ? ''
                                : statusMeta.label}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {/* Blinking Approaching / Held LED Ticker Strip */}
                {activeNotice && (
                  <div
                    className="atos-board-ticker"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '3px 8px',
                      backgroundColor: activeNotice.bg,
                      borderTop: `1px solid ${activeNotice.border}`,
                      fontSize: 10.5,
                      fontWeight: 700,
                    }}
                  >
                    <span
                      className={activeNotice.className}
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        backgroundColor: activeNotice.color,
                        display: 'inline-block',
                        flexShrink: 0,
                      }}
                    />
                    <span className={activeNotice.className} style={{ color: activeNotice.color }}>
                      {activeNotice.text}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {isEntryRestricted && (
        <div
          className="atos-board-restriction-notice"
          role="status"
          aria-live="polite"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '5px 9px',
            backgroundColor: '#1E0B0E',
            border: '1px solid #7F1D1D',
            borderLeft: '3px solid #EF4444',
            borderRadius: 3,
            fontSize: 10.5,
            fontWeight: 600,
            color: '#FECACA',
          }}
        >
          <span
            className="atos-board-restriction-dot"
            aria-hidden="true"
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              backgroundColor: '#EF4444',
              flexShrink: 0,
            }}
          />
          <span>現在、ホーム混雑のため入場規制を実施しています</span>
        </div>
      )}
    </section>
  );
}

export default StationBoardPanel;
