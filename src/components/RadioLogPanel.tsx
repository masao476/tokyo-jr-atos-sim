/**
 * TOKYO ATOS-23 — Radio & Operation Log Panel (src/components/RadioLogPanel.tsx)
 * Filterable monospace-timestamped feed with clickable station/train focus links.
 */

import React, { useEffect, useRef, useState } from 'react';
import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import type { RadioCategory, RadioLogEntry } from '../sim/types';

export interface RadioLogPanelProps {
  logs: RadioLogEntry[];
  onFocusStation: (stationId: string) => void;
  onFocusTrainNumber: (trainNumber: string) => void;
  onSpeakLog?: (entry: RadioLogEntry) => void;
}

type LogFilter = 'ALL' | RadioCategory;

const FILTER_ITEMS: Array<{ value: LogFilter; label: string }> = [
  { value: 'ALL', label: '全件' },
  { value: 'EMERGENCY', label: '緊急' },
  { value: 'DRIVER', label: '無線' },
  { value: 'CONDUCTOR', label: '車掌' },
  { value: 'STATION', label: '駅' },
  { value: 'DISPATCH', label: '指令' },
  { value: 'ATOS', label: 'ATOS' },
  { value: 'WEATHER', label: '気象' },
];

const CATEGORY_LABELS: Record<RadioCategory, string> = {
  EMERGENCY: '緊急',
  DRIVER: '無線',
  CONDUCTOR: '車掌',
  STATION: '駅',
  DISPATCH: '指令',
  ATOS: 'ATOS',
  WEATHER: '気象',
};

export const RadioLogPanel: React.FC<RadioLogPanelProps> = ({
  logs,
  onFocusStation,
  onFocusTrainNumber,
  onSpeakLog,
}) => {
  const [filter, setFilter] = useState<LogFilter>('ALL');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoFollowRef = useRef(true);

  const filteredLogs = filter === 'ALL' ? logs : logs.filter((entry) => entry.category === filter);
  const visibleLogs = filteredLogs.slice(-140).reverse();
  const emergencyCount = logs.filter((e) => e.category === 'EMERGENCY').length;
  const latestLogId = logs.length > 0 ? logs[logs.length - 1].id : '';

  // Keep newest entry in view when scrolled to top (since newest-first)
  useEffect(() => {
    const el = scrollRef.current;
    if (el && autoFollowRef.current) {
      el.scrollTop = 0;
    }
  }, [latestLogId]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    autoFollowRef.current = el.scrollTop < 24;
  };

  return (
    <div className="atos-radio-panel">
      <div className="atos-radio-filters" role="group" aria-label="ログ種別フィルタ">
        {FILTER_ITEMS.map((item) => {
          const active = filter === item.value;
          return (
            <button
              key={item.value}
              type="button"
              className={`atos-btn atos-btn--xs ${
                active
                  ? item.value === 'EMERGENCY'
                    ? 'atos-btn--danger'
                    : 'atos-btn--active'
                  : 'atos-btn--ghost'
              }`}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
              {item.value === 'EMERGENCY' && emergencyCount > 0 && (
                <span className="atos-badge-dot">{emergencyCount}</span>
              )}
            </button>
          );
        })}
      </div>

      <div className="atos-radio-scroll" ref={scrollRef} onScroll={handleScroll}>
        {visibleLogs.length === 0 ? (
          <div style={{ padding: 14, textAlign: 'center', color: 'var(--atos-text-muted)', fontSize: 11 }}>
            該当するログはありません
          </div>
        ) : (
          visibleLogs.map((entry) => {
            const line = entry.lineId ? LINES[entry.lineId] : null;
            const st = entry.stationId ? STATIONS[entry.stationId] : null;
            return (
              <div key={entry.id} className={`atos-log-entry cat-${entry.category}`}>
                <div className="atos-log-meta">
                  <span className="atos-log-time">{entry.timestampStr}</span>
                  <span className={`atos-log-cat cat-${entry.category}`}>
                    {CATEGORY_LABELS[entry.category]}
                  </span>
                  {line && (
                    <span
                      className="atos-line-code"
                      style={{
                        backgroundColor: line.color,
                        color:
                          entry.lineId === 'JB' || entry.lineId === 'JY'
                            ? '#0B1016'
                            : '#F8FAFC',
                      }}
                    >
                      {line.id}
                    </span>
                  )}
                  {st && entry.stationId && (
                    <button
                      type="button"
                      className="atos-log-link"
                      onClick={() => onFocusStation(entry.stationId!)}
                      title={`${st.nameJa}駅へフォーカス`}
                    >
                      {st.nameJa}
                    </button>
                  )}
                  {entry.trainNumber && (
                    <button
                      type="button"
                      className="atos-log-link tabular"
                      onClick={() => onFocusTrainNumber(entry.trainNumber!)}
                      title={`列車 ${entry.trainNumber} を選択`}
                    >
                      {entry.trainNumber}
                    </button>
                  )}
                  {onSpeakLog && (
                    <button
                      type="button"
                      className="atos-log-speak-btn"
                      onClick={() => onSpeakLog(entry)}
                      title="この報告を音声で読み上げ"
                      aria-label="音声読み上げ"
                    >
                      🔊
                    </button>
                  )}
                </div>
                <div className="atos-log-text">{entry.text}</div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export default RadioLogPanel;
