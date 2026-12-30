/**
 * TOKYO ATOS-23 — Left Dock Train List & Line Summary Panel
 * (src/components/TrainListPanel.tsx)
 * Displays all 11 line summary chips, search/sort controls, and live train roster.
 */

import React, { useMemo, useState } from 'react';
import { LINE_ORDER, LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import type {
  LineId,
  LineSummary,
  SignalAspect,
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
}

type SortMode = 'PRIORITY' | 'LINE' | 'NUMBER';

const ASPECT_COLORS: Record<SignalAspect, string> = {
  R: '#EF4444',
  YY: '#F97316',
  Y: '#FACC15',
  YG: '#A3E635',
  G: '#22C55E',
};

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
  if (train.delaySec >= 60) return 3;
  return 4;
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
}) => {
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('PRIORITY');

  const summaryByLine = useMemo(() => {
    const map = new Map<LineId, LineSummary>();
    for (const s of lineSummaries) map.set(s.lineId, s);
    return map;
  }, [lineSummaries]);

  const filteredTrains = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = trains.filter((t) => {
      if (t.state === 'FINISHED' || t.state === 'CANCELLED') return false;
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
  }, [trains, selectedLineId, query, sortMode]);

  const totalDelayed = useMemo(
    () => trains.filter((t) => t.delaySec >= 60).length,
    [trains],
  );

  return (
    <aside className="atos-dock-left" aria-label="在線列車・路線一覧">
      <div className="atos-panel-header">
        <div className="atos-panel-title">
          <span>路線・在線一覧</span>
          <span className="atos-panel-count tabular">{filteredTrains.length}本</span>
        </div>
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
            <span>{trains.length}</span>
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
                  {isFaulted
                    ? '⚠ 車両故障'
                    : isHeld
                      ? `抑止 · ${formatLocation(train)}`
                      : formatLocation(train)}
                </span>

                <span
                  className={`atos-train-delay${isSevere ? ' is-severe' : isLate ? ' is-late' : ''}`}
                >
                  {isFaulted ? '故障' : isLate ? `+${delayMin}分` : '定刻'}
                </span>

                <span className="atos-train-type">{TYPE_SHORT[train.trainType]}</span>

                <span className="atos-train-aspect">
                  <span
                    className="atos-aspect-dot"
                    style={{ backgroundColor: ASPECT_COLORS[train.aspect] }}
                    aria-hidden="true"
                  />
                  <span>{train.aspect}</span>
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
