/**
 * TOKYO ATOS-23 — Left Dock Train List & Line Summary Panel
 * (src/components/TrainListPanel.tsx)
 * Displays all 11 line summary chips, search/sort controls, and live train roster.
 */

import React, { useMemo, useState } from 'react';
import { LINE_ORDER, LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import { formatSignalIndication } from '../sim/signaling';
import type {
  LineId,
  LineSummary,
  TrainState,
  TrainType,
} from '../sim/types';

export interface TrainListPanelProps {
  trains: TrainState[];
  lineSummaries: LineSummary[];
  selectedLineId: LineId | 'ALL';
  selectedTrainId: string | null;
  onSelectLine: (lineId: LineId | 'ALL') => void;
  onSelectTrain: (train: TrainState) => void;
  onCollapse?: () => void;
  onSwitchToLite?: () => void;
}

type SortMode = 'PRIORITY' | 'LINE' | 'NUMBER';

function formatDurationMMSS(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const TYPE_SHORT: Record<TrainType, string> = {
  LOCAL: '各停',
  RAPID: '快速',
  SPECIAL_RAPID: '特快',
  COMMUTER_RAPID: '通快',
  LIMITED_EXPRESS: '特急',
  OUT_OF_SERVICE: '回送',
};

const LINE_RANK = new Map<LineId, number>(LINE_ORDER.map((id, idx) => [id, idx]));

function priorityScore(train: TrainState): number {
  if (train.state === 'FAULTED') return 0;
  if (train.state === 'HELD' || train.heldByDispatcher) return 1;
  if (train.state === 'WAITING_SIGNAL') return 2;
  if (train.state === 'TURNBACK') return 3;
  if (train.delaySec >= 60) return 4;
  return 5;
}

function formatLocation(train: TrainState): string {
  const cur = train.currentStationId ? STATIONS[train.currentStationId]?.nameJa : null;
  const next = train.nextStationId ? STATIONS[train.nextStationId]?.nameJa : null;
  if (cur) return `${cur}停`;
  if (next) return `→ ${next}`;
  return '走行中';
}

export const TrainListPanel: React.FC<TrainListPanelProps> = ({
  trains,
  lineSummaries,
  selectedLineId,
  selectedTrainId,
  onSelectLine,
  onSelectTrain,
  onCollapse,
  onSwitchToLite,
}) => {
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('PRIORITY');

  const summaryByLine = useMemo(() => {
    const map = new Map<LineId, LineSummary>();
    for (const s of lineSummaries) map.set(s.lineId, s);
    return map;
  }, [lineSummaries]);

  const activeTrains = useMemo(
    () => trains.filter((t) => t.state !== 'FINISHED' && t.state !== 'CANCELLED'),
    [trains],
  );

  const filteredTrains = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = activeTrains.filter((t) => {
      if (selectedLineId !== 'ALL' && t.lineId !== selectedLineId) return false;
      if (!q) return true;
      const line = LINES[t.lineId];
      const curName = t.currentStationId ? STATIONS[t.currentStationId]?.nameJa ?? '' : '';
      const nextName = t.nextStationId ? STATIONS[t.nextStationId]?.nameJa ?? '' : '';
      return (
        t.trainNumber.toLowerCase().includes(q) ||
        t.lineId.toLowerCase().includes(q) ||
        (line?.shortName ?? '').toLowerCase().includes(q) ||
        t.destinationName.toLowerCase().includes(q) ||
        curName.toLowerCase().includes(q) ||
        nextName.toLowerCase().includes(q)
      );
    });

    list.sort((a, b) => {
      if (sortMode === 'PRIORITY') {
        const pa = priorityScore(a);
        const pb = priorityScore(b);
        if (pa !== pb) return pa - pb;
        if (b.delaySec !== a.delaySec) return b.delaySec - a.delaySec;
        return a.trainNumber.localeCompare(b.trainNumber, 'en', { numeric: true });
      }
      if (sortMode === 'LINE') {
        const la = LINE_RANK.get(a.lineId) ?? 99;
        const lb = LINE_RANK.get(b.lineId) ?? 99;
        if (la !== lb) return la - lb;
        return b.delaySec - a.delaySec;
      }
      return a.trainNumber.localeCompare(b.trainNumber, 'en', { numeric: true });
    });

    return list;
  }, [activeTrains, selectedLineId, query, sortMode]);

  const totalDelayed = useMemo(
    () => activeTrains.filter((t) => t.delaySec >= 60).length,
    [activeTrains],
  );

  return (
    <aside className="atos-dock-left" aria-label="在線列車・路線一覧">
      <div className="atos-panel-header">
        <div className="atos-panel-title">
          <span>路線・在線一覧</span>
          <span className="atos-panel-count tabular">{filteredTrains.length}本</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {onSwitchToLite && (
            <button
              type="button"
              className="atos-btn atos-btn--xs"
              onClick={onSwitchToLite}
              title="初心者向け「ぼくは鉄道指令員（かんたん版）」へ切り替え"
            >
              かんたん版
            </button>
          )}
          {onCollapse && (
            <button
              type="button"
              className="atos-btn atos-btn--xs atos-btn--ghost"
              onClick={onCollapse}
              title="左パネルを閉じる"
            >
              ◀
            </button>
          )}
        </div>
      </div>

      {/* All 11 Line Summary Chips */}
      <div className="atos-line-grid">
        <button
          type="button"
          className={`atos-line-chip ${selectedLineId === 'ALL' ? 'is-active' : ''}`}
          style={{ borderLeftColor: '#90A4B8' }}
          onClick={() => onSelectLine('ALL')}
          title="全11路線を表示"
        >
          <span className="atos-line-chip-id">ALL</span>
          <span className="atos-line-chip-meta">
            <span>{activeTrains.length}</span>
            {totalDelayed > 0 && <span className="atos-line-chip-delay">!{totalDelayed}</span>}
          </span>
        </button>

        {LINE_ORDER.map((lineId) => {
          const line = LINES[lineId];
          const sum = summaryByLine.get(lineId);
          const isActive = selectedLineId === lineId;
          const isSuspended = (sum?.suspendedSections ?? 0) > 0;
          return (
            <button
              key={lineId}
              type="button"
              className={`atos-line-chip${isActive ? ' is-active' : ''}${isSuspended ? ' is-suspended' : ''}`}
              style={{ borderLeftColor: line.color }}
              onClick={() => onSelectLine(isActive ? 'ALL' : lineId)}
              title={`${line.nameJa}（稼働 ${sum?.activeCount ?? 0}本 / 遅延 ${sum?.delayedCount ?? 0}本${isSuspended ? ` / 見合 ${sum?.suspendedSections}区間` : ''}）`}
            >
              <span className="atos-line-chip-id">{lineId}</span>
              <span className="atos-line-chip-meta">
                <span>{sum?.activeCount ?? 0}</span>
                {isSuspended ? (
                  <span className="atos-line-chip-susp">止</span>
                ) : (sum?.faultedCount ?? 0) > 0 ? (
                  <span className="atos-line-chip-susp">故</span>
                ) : (sum?.delayedCount ?? 0) > 0 ? (
                  <span className="atos-line-chip-delay">+{sum?.delayedCount}</span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>

      {/* Search & Sort Controls */}
      <div className="atos-list-controls">
        <input
          type="search"
          className="atos-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="列番・駅名・路線で検索…"
          aria-label="列車検索"
        />
        <div className="atos-sort-tabs" role="tablist" aria-label="並び替え">
          {(
            [
              ['PRIORITY', '遅延・異常順'],
              ['LINE', '路線順'],
              ['NUMBER', '列番順'],
            ] as Array<[SortMode, string]>
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={sortMode === mode}
              className={`atos-btn atos-btn--xs ${sortMode === mode ? 'atos-btn--active' : 'atos-btn--ghost'}`}
              onClick={() => setSortMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable Train Rows */}
      <div className="atos-train-scroll">
        {filteredTrains.length === 0 ? (
          <div style={{ padding: 14, textAlign: 'center', color: 'var(--atos-text-muted)', fontSize: 11 }}>
            該当する在線列車がありません
          </div>
        ) : (
          filteredTrains.map((train) => {
            const line = LINES[train.lineId];
            const delayMin = Math.floor(train.delaySec / 60);
            const isSelected = train.id === selectedTrainId;
            const isFaulted = train.state === 'FAULTED';
            const isHeld = train.state === 'HELD' || train.heldByDispatcher;
            const isLate = delayMin >= 1;
            const isSevere = delayMin >= 5;
            const rowClasses = [
              'atos-train-row',
              isSelected ? 'is-selected' : '',
              isFaulted ? 'is-faulted' : isHeld ? 'is-held' : '',
            ]
              .filter(Boolean)
              .join(' ');

            const ind = formatSignalIndication(train.lineId, train.aspect, train.atcLimitKmh);
            const strandedSec = train.betweenStationStoppedSec ?? 0;
            const isStranded = strandedSec >= 90;

            return (
              <button
                key={train.id}
                type="button"
                className={rowClasses}
                onClick={() => onSelectTrain(train)}
                title={`${line.nameJa} ${train.trainNumber} ${train.destinationName}行`}
              >
                <span className="atos-train-num">
                  <span
                    className="atos-line-code"
                    style={{
                      backgroundColor: line.color,
                      color:
                        train.lineId === 'JB' || train.lineId === 'JY'
                          ? '#0B1016'
                          : '#F8FAFC',
                    }}
                  >
                    {train.lineId}
                  </span>
                  <span>{train.trainNumber}</span>
                </span>

                <span className="atos-train-loc">
                  <span className="atos-train-loc-text">
                    {isFaulted
                      ? '⚠ 車両故障'
                      : isHeld
                        ? `抑止 · ${formatLocation(train)}`
                        : train.state === 'TURNBACK'
                          ? `折返 · ${formatLocation(train)}`
                          : train.state === 'WAITING_SIGNAL'
                            ? `信号待 · ${formatLocation(train)}`
                            : formatLocation(train)}
                  </span>
                  {train.isExtra && (
                    <span
                      className="atos-stranded-badge"
                      style={{ color: '#6EE7B7', borderColor: '#059669', backgroundColor: '#0A291F' }}
                      title="臨時特発列車"
                    >
                      臨
                    </span>
                  )}
                  {train.cautionMode25 && (
                    <span
                      className="atos-stranded-badge"
                      style={{ color: '#FCD34D', borderColor: '#92400E', backgroundColor: '#2B1F0A' }}
                      title="25km/h注意運転中"
                    >
                      25徐
                    </span>
                  )}
                  {isStranded && (
                    <span
                      className="atos-stranded-badge tabular"
                      title={`駅間停止継続 ${formatDurationMMSS(strandedSec)}（3分超で車掌無線・信頼低下）`}
                    >
                      駅間停
                    </span>
                  )}
                </span>

                <span
                  className={`atos-train-delay${isSevere ? ' is-severe' : isLate ? ' is-late' : ''}`}
                >
                  {isFaulted ? '故障' : isLate ? `+${delayMin}分` : '定刻'}
                </span>

                <span className="atos-train-type">{TYPE_SHORT[train.trainType]}</span>

                <span className="atos-train-aspect" title={ind.fullLabel}>
                  {ind.isAtc ? (
                    <span
                      className="atos-atc-badge tabular"
                      style={{
                        borderColor: ind.color,
                        color: ind.color,
                      }}
                    >
                      {ind.code}
                    </span>
                  ) : (
                    <>
                      <span
                        className="atos-aspect-dot"
                        style={{ backgroundColor: ind.color }}
                        aria-hidden="true"
                      />
                      <span>{ind.code}</span>
                    </>
                  )}
                </span>

                <span className="atos-train-dest">{train.destinationName}行</span>

                <span className="atos-train-speed">{Math.round(train.speedKmh)}km/h</span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
};

export default TrainListPanel;
