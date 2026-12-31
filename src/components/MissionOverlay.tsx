/**
 * TOKYO ATOS-23 — Dispatch Mission Dock & Assistant Advice Bar
 * (src/components/MissionOverlay.tsx)
 *
 * Non-blocking center-stage overlay displaying active dispatch mission requests
 * (top-right, max 2 visible cards) and the compact assistant advice bar (bottom-left).
 * Matte JR East ATOS control-room palette; zero external assets.
 */

import React, { useEffect, useState } from 'react';
import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import type {
  DepotSnapshotEntry,
  DispatchCommand,
  DispatchMission,
  MissionUrgency,
  SpeechQueueItem,
} from '../sim/types';

export interface MissionOverlayProps {
  missions: DispatchMission[];
  assistantAdvice: string | null;
  assistantEnabled: boolean;
  onToggleAssistant: (enabled: boolean) => void;
  onSelectChoice: (missionId: string, choiceId: string) => void;
  onFocusStation: (stationId: string) => void;
  onSpeakText: (text: string, role?: SpeechQueueItem['speakerRole']) => void;
  voiceEnabled: boolean;
  depots?: DepotSnapshotEntry[];
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  hideNavBar?: boolean;
  crowdGuidanceRemaining?: number;
  crowdGuidanceCooldownSec?: number;
}

const URGENCY_RANK: Record<MissionUrgency, number> = {
  CRITICAL: 3,
  HIGH: 2,
  NORMAL: 1,
};

const URGENCY_META: Record<
  MissionUrgency,
  { label: string; stripe: string; badgeBg: string; badgeBorder: string; badgeText: string }
> = {
  CRITICAL: {
    label: '緊急',
    stripe: '#EF4444',
    badgeBg: '#2B1216',
    badgeBorder: '#8F262E',
    badgeText: '#FCA5A5',
  },
  HIGH: {
    label: '優先',
    stripe: '#F59E0B',
    badgeBg: '#2A1E09',
    badgeBorder: '#875912',
    badgeText: '#FCD34D',
  },
  NORMAL: {
    label: '要請',
    stripe: '#38BDF8',
    badgeBg: '#0F2536',
    badgeBorder: '#1E5A82',
    badgeText: '#BAE6FD',
  },
};

function formatRemaining(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getLineBadgeTextColor(hexColor: string): string {
  const clean = hexColor.replace('#', '');
  if (clean.length !== 6) return '#F8FAFC';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return '#F8FAFC';
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#0B1016' : '#F8FAFC';
}

function formatTrustDelta(delta: number): string {
  if (delta > 0) return `信頼+${delta}`;
  if (delta < 0) return `信頼${delta}`;
  return '信頼±0';
}

interface ChoiceDepotStatus {
  depotId: DepotSnapshotEntry['id'];
  label: string;
  tone: 'DEPLETED' | 'COOLING' | 'READY';
  tooltip: string;
}

const DEPOT_STATUS_META: Record<
  ChoiceDepotStatus['tone'],
  { bg: string; border: string; color: string }
> = {
  DEPLETED: {
    bg: '#2B1216',
    border: '#8F262E',
    color: '#FCA5A5',
  },
  COOLING: {
    bg: '#2A1E09',
    border: '#875912',
    color: '#FCD34D',
  },
  READY: {
    bg: '#0D241C',
    border: '#1E5C45',
    color: '#6EE7B7',
  },
};

function getChoiceDepotStatuses(
  commands: DispatchCommand[],
  depots?: DepotSnapshotEntry[],
): ChoiceDepotStatus[] {
  if (!depots || depots.length === 0) return [];
  const uniqueDepotIds: DepotSnapshotEntry['id'][] = [];
  for (const cmd of commands) {
    if (cmd.type === 'DISPATCH_EXTRA' && !uniqueDepotIds.includes(cmd.depotId)) {
      uniqueDepotIds.push(cmd.depotId);
    }
  }
  if (uniqueDepotIds.length === 0) return [];

  const showDepotName = uniqueDepotIds.length > 1;
  const statuses: ChoiceDepotStatus[] = [];

  for (const depotId of uniqueDepotIds) {
    const depot = depots.find((d) => d.id === depotId);
    if (!depot) continue;
    const shortName = STATIONS[depot.stationId]?.nameJa ?? depot.nameJa;
    const prefix = showDepotName ? `${shortName} ` : '';

    if (depot.spareCount <= 0) {
      statuses.push({
        depotId,
        label: `${prefix}予備枯渇`,
        tone: 'DEPLETED',
        tooltip: `${depot.nameJa}：予備編成枯渇のため臨時出区不可`,
      });
    } else if (depot.cooldownRemainingSec > 0) {
      const waitSec = Math.ceil(depot.cooldownRemainingSec);
      statuses.push({
        depotId,
        label: `${prefix}準備中 ${waitSec}s`,
        tone: 'COOLING',
        tooltip: `${depot.nameJa}：臨時出区準備中（残り約${waitSec}秒）`,
      });
    } else {
      statuses.push({
        depotId,
        label: `${prefix}予備 ${depot.spareCount}本`,
        tone: 'READY',
        tooltip: `${depot.nameJa}：出区可能（予備 ${depot.spareCount}本）`,
      });
    }
  }

  return statuses;
}

const FONT_MONO =
  '"SFMono-Regular", Consolas, "Liberation Mono", "DejaVu Sans Mono", ui-monospace, monospace';

const MISSION_URGENT_STYLES = `
@keyframes atos-mission-urgent-pulse {
  0%, 100% {
    border-color: #EF4444;
    box-shadow: 0 0 0 1px rgba(239, 68, 68, 0.36), 0 6px 18px rgba(0, 0, 0, 0.54);
  }
  50% {
    border-color: #8F262E;
    box-shadow: 0 0 0 0 rgba(239, 68, 68, 0), 0 6px 18px rgba(0, 0, 0, 0.52);
  }
}

.atos-mission-card.atos-mission-card--urgent {
  animation: atos-mission-urgent-pulse 1.4s ease-in-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .atos-mission-card.atos-mission-card--urgent {
    animation: none;
  }
}
`;

export const MissionOverlay: React.FC<MissionOverlayProps> = ({
  missions,
  assistantAdvice,
  assistantEnabled,
  onToggleAssistant,
  onSelectChoice,
  onFocusStation,
  onSpeakText,
  voiceEnabled,
  depots,
  collapsed,
  onToggleCollapsed,
  hideNavBar = false,
  crowdGuidanceRemaining,
  crowdGuidanceCooldownSec,
}) => {
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const [openHintIds, setOpenHintIds] = useState<Record<string, boolean>>({});
  const [showAllMissions, setShowAllMissions] = useState(false);

  const isCollapsed = collapsed ?? internalCollapsed;
  const handleToggleHint = (missionId: string): void => {
    setOpenHintIds((prev) => ({
      ...prev,
      [missionId]: !prev[missionId],
    }));
  };
  const handleToggleCollapsed = (): void => {
    if (onToggleCollapsed) {
      onToggleCollapsed();
    } else {
      setInternalCollapsed((prev) => !prev);
    }
  };

  const activeMissions = missions
    .filter((m) => m.status === 'ACTIVE' || m.status === 'MANUAL_TRACKING')
    .sort((a, b) => {
      const aUrgent = a.remainingSec <= 30 ? 1 : 0;
      const bUrgent = b.remainingSec <= 30 ? 1 : 0;
      if (aUrgent !== bUrgent) return bUrgent - aUrgent;
      const rankDiff = URGENCY_RANK[b.urgency] - URGENCY_RANK[a.urgency];
      if (rankDiff !== 0) return rankDiff;
      return a.remainingSec - b.remainingSec;
    });

  const activeIdsKey = activeMissions.map((m) => m.id).join(',');
  useEffect(() => {
    const activeSet = new Set(activeIdsKey ? activeIdsKey.split(',') : []);
    setOpenHintIds((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeSet.has(k))) return prev;
      const next: Record<string, boolean> = {};
      for (const k of keys) {
        if (activeSet.has(k)) next[k] = prev[k];
      }
      return next;
    });
    if (activeSet.size <= 2) {
      setShowAllMissions(false);
    }
  }, [activeIdsKey]);

  const [dismissedAchievedIds, setDismissedAchievedIds] = useState<Set<string>>(() => new Set());
  const achievedIdsKey = missions
    .filter((m) => m.status === 'RESOLVED' && m.settlement?.status === 'ACHIEVED')
    .map((m) => m.id)
    .join(',');
  useEffect(() => {
    if (!achievedIdsKey) return;
    const ids = achievedIdsKey.split(',').filter(Boolean);
    const timers: number[] = [];
    for (const id of ids) {
      if (dismissedAchievedIds.has(id)) continue;
      timers.push(
        window.setTimeout(() => {
          setDismissedAchievedIds((prev) => {
            if (prev.has(id)) return prev;
            const next = new Set(prev);
            next.add(id);
            return next;
          });
        }, 6000),
      );
    }
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
  }, [achievedIdsKey, dismissedAchievedIds]);

  const verifyingMissions = missions.filter(
    (m) => m.status === 'RESOLVED' && m.settlement?.status === 'VERIFYING',
  );
  const recentAchievedMissions = missions.filter(
    (m) =>
      m.status === 'RESOLVED' &&
      m.settlement?.status === 'ACHIEVED' &&
      !dismissedAchievedIds.has(m.id),
  );
  const settlementCards = [...recentAchievedMissions, ...verifyingMissions].slice(0, 2);
  const hasAnyDockContent = activeMissions.length > 0 || settlementCards.length > 0;

  const visibleMissions = showAllMissions ? activeMissions : activeMissions.slice(0, 2);
  const overflowCount = Math.max(0, activeMissions.length - 2);
  const topUrgency: MissionUrgency = activeMissions[0]?.urgency ?? 'NORMAL';
  const topUrgencyMeta = URGENCY_META[topUrgency];

  const navDisplayText = assistantEnabled
    ? assistantAdvice || '運行状況を監視中（特別な推奨操作はありません）'
    : '副指令長ナビは停止中です';

  return (
    <div
      className="atos-mission-overlay"
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 18,
        overflow: 'hidden',
      }}
    >
      <style>{MISSION_URGENT_STYLES}</style>
      {/* 1. Mission Dock (Top-Right, below map toolbar) */}
      {hasAnyDockContent && (
        <aside
          className={`atos-mission-dock ${isCollapsed ? 'is-collapsed' : 'is-expanded'}`}
          data-tour="mission-dock"
          aria-label="指令要請ドック"
          style={{
            position: 'absolute',
            top: 68,
            right: 10,
            width: isCollapsed ? 'auto' : 322,
            maxWidth: 'calc(100% - 20px)',
            maxHeight: 'calc(100% - 156px)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            pointerEvents: 'auto',
          }}
        >
          {isCollapsed ? (
            <button
              type="button"
              className={`atos-mission-collapsed-pill urgency-${topUrgency}`}
              onClick={handleToggleCollapsed}
              title="要請パネルを展開"
              aria-expanded={false}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                padding: '6px 10px',
                borderRadius: 4,
                backgroundColor: '#0E151E',
                border: '1px solid #253244',
                borderLeft: `3px solid ${topUrgencyMeta.stripe}`,
                color: '#E5ECF3',
                fontSize: 11,
                fontWeight: 700,
                boxShadow: '0 4px 14px rgba(0, 0, 0, 0.48)',
                cursor: 'pointer',
              }}
            >
              <span
                className="atos-mission-collapsed-dot"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  backgroundColor: topUrgencyMeta.stripe,
                  flexShrink: 0,
                }}
              />
              <span
                className="atos-mission-collapsed-label"
                style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
              >
                {activeMissions.length > 0
                  ? `要請 ${activeMissions.length}件${verifyingMissions.length > 0 ? ` / 検証 ${verifyingMissions.length}` : ''}`
                  : `検証 ${verifyingMissions.length}件`}
              </span>
              {overflowCount > 0 && (
                <span
                  className="atos-mission-queue-badge"
                  style={{
                    padding: '1px 5px',
                    borderRadius: 3,
                    backgroundColor: '#182230',
                    border: '1px solid #384A62',
                    color: '#90A4B8',
                    fontSize: 9.5,
                    fontFamily: FONT_MONO,
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  +{overflowCount}件待機
                </span>
              )}
              <span
                className="atos-mission-toggle-arrow"
                style={{ color: '#90A4B8', fontSize: 10, marginLeft: 2 }}
              >
                ▾
              </span>
            </button>
          ) : (
            <>
              <div
                className="atos-mission-dock-header"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  padding: '5px 8px',
                  borderRadius: 4,
                  backgroundColor: '#0E151E',
                  border: '1px solid #253244',
                  boxShadow: '0 4px 12px rgba(0, 0, 0, 0.45)',
                  flexShrink: 0,
                }}
              >
                <div
                  className="atos-mission-dock-title-wrap"
                  style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}
                >
                  <span
                    className="atos-mission-dock-dot"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      backgroundColor: topUrgencyMeta.stripe,
                      flexShrink: 0,
                    }}
                  />
                  <span
                    className="atos-mission-dock-title"
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      color: '#E5ECF3',
                      whiteSpace: 'nowrap',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    指令要請 ({activeMissions.length})
                  </span>
                  {overflowCount > 0 && (
                    <button
                      type="button"
                      className="atos-mission-queue-badge"
                      onClick={() => setShowAllMissions((prev) => !prev)}
                      title={showAllMissions ? '上位2件のみ表示' : '待機中の要請もすべて表示'}
                      aria-expanded={showAllMissions}
                      style={{
                        padding: '1px 5px',
                        borderRadius: 3,
                        backgroundColor: showAllMissions ? '#0F2536' : '#182230',
                        border: `1px solid ${showAllMissions ? '#38BDF8' : '#384A62'}`,
                        color: showAllMissions ? '#BAE6FD' : '#CBD5E1',
                        fontSize: 9.5,
                        fontWeight: 700,
                        fontFamily: FONT_MONO,
                        fontVariantNumeric: 'tabular-nums',
                        whiteSpace: 'nowrap',
                        cursor: 'pointer',
                      }}
                    >
                      {showAllMissions ? '2件表示' : `+${overflowCount}件待機`}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="atos-mission-toggle-btn"
                  onClick={handleToggleCollapsed}
                  title="要請パネルを折りたたむ"
                  aria-label="要請パネルを折りたたむ"
                  aria-expanded={true}
                  style={{
                    padding: '2px 6px',
                    borderRadius: 3,
                    backgroundColor: '#141D29',
                    border: '1px solid #253244',
                    color: '#90A4B8',
                    fontSize: 10,
                    fontWeight: 600,
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                  }}
                >
                  折りたたむ ▴
                </button>
              </div>

              <div
                className="atos-mission-list"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  overflowY: 'auto',
                  minHeight: 0,
                  paddingRight: 1,
                }}
              >
                {visibleMissions.map((mission) => {
                  const meta = URGENCY_META[mission.urgency];
                  const lineDef = mission.lineId ? LINES[mission.lineId] : undefined;
                  const stationDef = STATIONS[mission.stationId];
                  const pct =
                    mission.timeLimitSec > 0
                      ? Math.max(0, Math.min(100, (mission.remainingSec / mission.timeLimitSec) * 100))
                      : 0;
                  const isLowTime = mission.remainingSec <= 30 || pct <= 25;
                  const isUrgent = mission.remainingSec <= 30;
                  const isUrgentPulse = isUrgent && mission.remainingSec > 0;
                  const isMidTime = !isLowTime && pct <= 50;
                  const timerColor = isLowTime
                    ? '#FCA5A5'
                    : isMidTime
                      ? '#FCD34D'
                      : '#CBD5E1';
                  const barColor = isLowTime ? '#EF4444' : meta.stripe;
                  const isTracking = mission.status === 'MANUAL_TRACKING';
                  const hasHint = Boolean(mission.assistantHint?.trim());
                  const isHintOpen = Boolean(openHintIds[mission.id]);
                  const speechRole: SpeechQueueItem['speakerRole'] =
                    mission.urgency === 'CRITICAL' ? 'EMERGENCY' : 'STATION';

                  return (
                    <section
                      key={mission.id}
                      className={[
                        'atos-mission-card',
                        `urgency-${mission.urgency}`,
                        isTracking ? 'is-manual-tracking' : '',
                        isUrgentPulse ? 'atos-mission-card--urgent' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      aria-label={`指令要請: ${mission.title}`}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '8px 9px',
                        borderRadius: 4,
                        backgroundColor: '#141D29',
                        border: isUrgentPulse
                          ? '1px solid #DC2626'
                          : '1px solid #253244',
                        borderLeft: `3px solid ${isUrgentPulse ? '#EF4444' : meta.stripe}`,
                        boxShadow: isUrgentPulse
                          ? '0 0 0 1px rgba(239, 68, 68, 0.36), 0 6px 18px rgba(0, 0, 0, 0.54)'
                          : '0 6px 18px rgba(0, 0, 0, 0.52)',
                        color: '#E5ECF3',
                      }}
                    >
                      {/* Card Header */}
                      <div
                        className="atos-mission-card-head"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <div
                          className="atos-mission-meta"
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 4,
                            minWidth: 0,
                          }}
                        >
                          <span
                            className={`atos-mission-urgency urgency-${mission.urgency}`}
                            style={{
                              padding: '1px 5px',
                              borderRadius: 2,
                              backgroundColor: meta.badgeBg,
                              border: `1px solid ${meta.badgeBorder}`,
                              color: meta.badgeText,
                              fontSize: 9.5,
                              fontWeight: 700,
                              letterSpacing: '0.02em',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {meta.label}
                          </span>
                          {lineDef && (
                            <span
                              className="atos-mission-line-badge"
                              style={{
                                padding: '1px 4px',
                                borderRadius: 2,
                                backgroundColor: lineDef.color,
                                color: getLineBadgeTextColor(lineDef.color),
                                fontSize: 9,
                                fontWeight: 700,
                                fontFamily: FONT_MONO,
                                lineHeight: 1.2,
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {lineDef.id}
                            </span>
                          )}
                          <span
                            className="atos-mission-requester"
                            style={{
                              fontSize: 10,
                              color: '#90A4B8',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              maxWidth: 112,
                            }}
                            title={
                              stationDef
                                ? `${mission.requester}（${stationDef.nameJa}）`
                                : mission.requester
                            }
                          >
                            {mission.requester}
                          </span>
                        </div>

                        <div
                          className="atos-mission-head-actions"
                          style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
                        >
                          {hasHint && (
                            <button
                              type="button"
                              className={`atos-mission-icon-btn atos-mission-hint-toggle-btn ${
                                isHintOpen ? 'is-open' : ''
                              }`}
                              onClick={() => handleToggleHint(mission.id)}
                              aria-expanded={isHintOpen}
                              aria-label={isHintOpen ? 'ヒントを閉じる' : '判断のヒントを表示'}
                              title={
                                isHintOpen
                                  ? '判断の視点を閉じる'
                                  : '判断の視点（ヒント）を表示'
                              }
                              style={{
                                padding: '2px 5px',
                                borderRadius: 3,
                                backgroundColor: isHintOpen ? '#0F2536' : '#0E151E',
                                border: `1px solid ${isHintOpen ? '#38BDF8' : '#253244'}`,
                                color: isHintOpen ? '#BAE6FD' : '#90A4B8',
                                fontSize: 9.5,
                                fontWeight: 700,
                                lineHeight: 1.2,
                                whiteSpace: 'nowrap',
                                cursor: 'pointer',
                              }}
                            >
                              ヒント
                            </button>
                          )}
                          <button
                            type="button"
                            className={`atos-mission-icon-btn atos-mission-speak-btn ${
                              voiceEnabled ? '' : 'is-muted'
                            }`}
                            onClick={() => onSpeakText(mission.speechText, speechRole)}
                            title={
                              voiceEnabled
                                ? '要請内容を音声で読み上げ'
                                : '音声OFF（上部バーで有効化）'
                            }
                            aria-label="要請内容を音声で読み上げ"
                            style={{
                              padding: '2px 5px',
                              borderRadius: 3,
                              backgroundColor: '#0E151E',
                              border: '1px solid #253244',
                              color: voiceEnabled ? '#CBD5E1' : '#65798D',
                              fontSize: 10.5,
                              lineHeight: 1.2,
                              opacity: voiceEnabled ? 1 : 0.65,
                              cursor: 'pointer',
                            }}
                          >
                            🔊
                          </button>
                          <button
                            type="button"
                            className="atos-mission-icon-btn atos-mission-focus-btn"
                            onClick={() => onFocusStation(mission.stationId)}
                            title={
                              stationDef
                                ? `${stationDef.nameJa}駅へフォーカス`
                                : '対象駅へフォーカス'
                            }
                            style={{
                              padding: '2px 6px',
                              borderRadius: 3,
                              backgroundColor: '#0F2536',
                              border: '1px solid #1E5A82',
                              color: '#BAE6FD',
                              fontSize: 10,
                              fontWeight: 700,
                              lineHeight: 1.2,
                              whiteSpace: 'nowrap',
                              cursor: 'pointer',
                            }}
                          >
                            現場
                          </button>
                        </div>
                      </div>

                      {/* Title & Countdown */}
                      <div
                        className="atos-mission-title-row"
                        style={{
                          display: 'flex',
                          alignItems: 'baseline',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div
                          className="atos-mission-title"
                          style={{
                            fontSize: 12,
                            fontWeight: 700,
                            color: '#E5ECF3',
                            lineHeight: 1.35,
                            minWidth: 0,
                          }}
                        >
                          {mission.title}
                        </div>
                        <span
                          className={`atos-mission-countdown ${isLowTime ? 'is-critical' : ''}`}
                          style={{
                            fontFamily: FONT_MONO,
                            fontVariantNumeric: 'tabular-nums',
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: timerColor,
                            whiteSpace: 'nowrap',
                            flexShrink: 0,
                          }}
                        >
                          残り {formatRemaining(mission.remainingSec)}
                        </span>
                      </div>

                      {/* Countdown Progress Bar */}
                      <div
                        className="atos-mission-timer-track"
                        aria-hidden="true"
                        style={{
                          width: '100%',
                          height: 3,
                          borderRadius: 2,
                          backgroundColor: '#0B1016',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          className={`atos-mission-timer-fill ${isLowTime ? 'is-critical' : ''}`}
                          style={{
                            width: `${pct}%`,
                            height: '100%',
                            backgroundColor: barColor,
                            transition: 'width 0.35s linear, background-color 0.2s ease',
                          }}
                        />
                      </div>

                      {/* Situation Summary */}
                      <div
                        className="atos-mission-summary"
                        style={{
                          fontSize: 11,
                          lineHeight: 1.45,
                          color: '#C5D3E2',
                        }}
                      >
                        {mission.situationSummary}
                      </div>

                      {/* Optional Spoiler-Free Assistant Hint */}
                      {hasHint && isHintOpen && (
                        <div
                          className="atos-mission-hint"
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 5,
                            padding: '4px 6px',
                            borderRadius: 3,
                            backgroundColor: '#0E151E',
                            border: '1px solid #1E3348',
                            borderLeft: '2px solid #38BDF8',
                            fontSize: 10,
                            lineHeight: 1.4,
                            color: '#BAE6FD',
                          }}
                        >
                          <span
                            className="atos-mission-hint-badge"
                            style={{
                              padding: '0 4px',
                              borderRadius: 2,
                              backgroundColor: '#0F2536',
                              border: '1px solid #1E5A82',
                              color: '#7DD3FC',
                              fontSize: 9,
                              fontWeight: 700,
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                              lineHeight: '15px',
                            }}
                          >
                            判断ヒント
                          </span>
                          <span className="atos-mission-hint-text" style={{ minWidth: 0 }}>
                            {mission.assistantHint}
                          </span>
                        </div>
                      )}

                      {/* Choices or Live Manual Tracking Checklist */}
                      {isTracking ? (
                        (() => {
                          const steps = mission.manualSteps ?? [];
                          const totalSteps = steps.length;
                          const doneSteps = steps.filter((s) => s.completed).length;
                          const allDone = totalSteps > 0 && doneSteps === totalSteps;

                          return (
                            <div
                              className="atos-mission-tracking-panel"
                              style={{ display: 'flex', flexDirection: 'column', gap: 5 }}
                            >
                              <div
                                className="atos-mission-tracking-banner"
                                role="status"
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 6,
                                  padding: '5px 8px',
                                  borderRadius: 3,
                                  backgroundColor: allDone ? '#0D241C' : '#0F2536',
                                  border: `1px solid ${allDone ? '#1E5C45' : '#1E5A82'}`,
                                  borderLeft: `2px solid ${allDone ? '#34D399' : '#38BDF8'}`,
                                  color: allDone ? '#A7F3D0' : '#BAE6FD',
                                  fontSize: 10.5,
                                  fontWeight: 700,
                                  lineHeight: 1.35,
                                }}
                              >
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    minWidth: 0,
                                  }}
                                >
                                  <span
                                    className="atos-mission-tracking-dot"
                                    aria-hidden="true"
                                    style={{
                                      width: 6,
                                      height: 6,
                                      borderRadius: '50%',
                                      backgroundColor: allDone ? '#34D399' : '#38BDF8',
                                      flexShrink: 0,
                                    }}
                                  />
                                  <span>
                                    {totalSteps > 0
                                      ? '手動対応チェックリスト'
                                      : '手動対応追跡中：対象へ直接指令を実行'}
                                  </span>
                                </div>
                                {totalSteps > 0 && (
                                  <span
                                    className="atos-mission-progress-badge"
                                    style={{
                                      padding: '1px 5px',
                                      borderRadius: 2,
                                      backgroundColor: allDone ? '#0B1A14' : '#0B1824',
                                      border: `1px solid ${allDone ? '#2A7A5B' : '#25648D'}`,
                                      color: allDone ? '#6EE7B7' : '#BAE6FD',
                                      fontSize: 9.5,
                                      fontWeight: 700,
                                      fontFamily: FONT_MONO,
                                      fontVariantNumeric: 'tabular-nums',
                                      whiteSpace: 'nowrap',
                                      flexShrink: 0,
                                    }}
                                  >
                                    達成 {doneSteps}/{totalSteps}
                                  </span>
                                )}
                              </div>

                              {totalSteps > 0 && (
                                <ul
                                  className="atos-mission-checklist"
                                  style={{
                                    listStyle: 'none',
                                    margin: 0,
                                    padding: 0,
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 3,
                                  }}
                                >
                                  {steps.map((step) => {
                                    const targetStationId =
                                      step.focusStationId ?? mission.stationId;
                                    const targetStation = targetStationId
                                      ? STATIONS[targetStationId]
                                      : undefined;

                                    return (
                                      <li
                                        key={step.id}
                                        className={`atos-mission-step-row ${
                                          step.completed ? 'is-completed' : 'is-pending'
                                        }`}
                                        aria-label={`${step.completed ? '達成済み' : '未達成'}: ${
                                          step.label
                                        }`}
                                        style={{
                                          display: 'flex',
                                          alignItems: 'flex-start',
                                          justifyContent: 'space-between',
                                          gap: 6,
                                          padding: '4px 6px',
                                          borderRadius: 3,
                                          backgroundColor: step.completed
                                            ? '#0C141C'
                                            : '#0E151E',
                                          border: `1px solid ${
                                            step.completed ? '#1A2F28' : '#253244'
                                          }`,
                                        }}
                                      >
                                        <div
                                          style={{
                                            display: 'flex',
                                            alignItems: 'flex-start',
                                            gap: 5,
                                            minWidth: 0,
                                            flex: '1 1 auto',
                                          }}
                                        >
                                          <span
                                            className="atos-mission-step-check"
                                            aria-hidden="true"
                                            style={{
                                              color: step.completed
                                                ? '#34D399'
                                                : '#94A3B8',
                                              fontSize: 11,
                                              lineHeight: 1.3,
                                              flexShrink: 0,
                                            }}
                                          >
                                            {step.completed ? '☑' : '☐'}
                                          </span>
                                          <span
                                            className="atos-mission-step-label"
                                            style={{
                                              fontSize: 10,
                                              lineHeight: 1.35,
                                              color: step.completed
                                                ? '#94A3B8'
                                                : '#F8FAFC',
                                              textDecoration: step.completed
                                                ? 'line-through'
                                                : 'none',
                                              minWidth: 0,
                                              wordBreak: 'break-word',
                                            }}
                                          >
                                            {step.label}
                                          </span>
                                        </div>
                                        {targetStationId && (
                                          <button
                                            type="button"
                                            className="atos-mission-icon-btn atos-mission-step-focus-btn"
                                            onClick={() => onFocusStation(targetStationId)}
                                            title={
                                              targetStation
                                                ? `${targetStation.nameJa}駅へ移動`
                                                : '対象駅へ移動'
                                            }
                                            style={{
                                              padding: '1px 5px',
                                              borderRadius: 2,
                                              backgroundColor: step.completed
                                                ? '#0B1016'
                                                : '#0F2536',
                                              border: `1px solid ${
                                                step.completed ? '#253244' : '#1E5A82'
                                              }`,
                                              color: step.completed
                                                ? '#65798D'
                                                : '#BAE6FD',
                                              fontSize: 9.5,
                                              fontWeight: 700,
                                              lineHeight: 1.3,
                                              whiteSpace: 'nowrap',
                                              flexShrink: 0,
                                              cursor: 'pointer',
                                            }}
                                          >
                                            移動
                                          </button>
                                        )}
                                      </li>
                                    );
                                  })}
                                </ul>
                              )}
                            </div>
                          );
                        })()
                      ) : (
                        <div
                          className="atos-mission-choices"
                          style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                        >
                          {mission.choices.map((choice) => {
                            if (choice.isManualMode) {
                              return (
                                <button
                                  key={choice.id}
                                  type="button"
                                  className="atos-mission-choice-btn is-manual"
                                  onClick={() => onSelectChoice(mission.id, choice.id)}
                                  title={choice.description}
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    alignItems: 'stretch',
                                    gap: 2,
                                    width: '100%',
                                    padding: '5px 8px',
                                    borderRadius: 3,
                                    backgroundColor: 'transparent',
                                    border: '1px solid #38BDF8',
                                    color: '#BAE6FD',
                                    textAlign: 'left',
                                    cursor: 'pointer',
                                  }}
                                >
                                  <div
                                    className="atos-mission-choice-top"
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 6,
                                    }}
                                  >
                                    <span
                                      className="atos-mission-choice-label"
                                      style={{
                                        fontSize: 11,
                                        fontWeight: 700,
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      {choice.label} [+{choice.rewardScore}pt]
                                    </span>
                                    <span
                                      className="atos-mission-choice-tag is-manual"
                                      style={{
                                        padding: '0 4px',
                                        borderRadius: 2,
                                        backgroundColor: '#0F2536',
                                        border: '1px solid #1E5A82',
                                        color: '#7DD3FC',
                                        fontSize: 9,
                                        fontWeight: 700,
                                        whiteSpace: 'nowrap',
                                        flexShrink: 0,
                                      }}
                                    >
                                      {choice.tag}
                                    </span>
                                  </div>
                                </button>
                              );
                            }

                            const trustText = formatTrustDelta(choice.trustDelta);
                            const depotStatuses = getChoiceDepotStatuses(
                              choice.commands,
                              depots,
                            );
                            const isDepleted = depotStatuses.some(
                              (s) => s.tone === 'DEPLETED',
                            );
                            const isCooling =
                              !isDepleted &&
                              depotStatuses.some((s) => s.tone === 'COOLING');
                            const hasNoDepotCommand =
                              mission.kind === 'CROWD_RELIEF' &&
                              choice.id === 'extra-dispatch' &&
                              choice.commands.length === 0;
                            const isGuidanceExhausted =
                              choice.id === 'crowd-guidance' &&
                              typeof crowdGuidanceRemaining === 'number' &&
                              crowdGuidanceRemaining <= 0;
                            const isGuidanceCooling =
                              choice.id === 'crowd-guidance' &&
                              !isGuidanceExhausted &&
                              typeof crowdGuidanceCooldownSec === 'number' &&
                              crowdGuidanceCooldownSec > 0;
                            const isDisabled =
                              isDepleted ||
                              isCooling ||
                              hasNoDepotCommand ||
                              isGuidanceExhausted ||
                              isGuidanceCooling;
                            const statusTooltipNotes = depotStatuses
                              .filter((s) => s.tone !== 'READY')
                              .map((s) => s.tooltip);
                            if (isGuidanceExhausted) {
                              statusTooltipNotes.push('今シフトの係員増員・整理誘導の上限（3回）に達しました。');
                            } else if (isGuidanceCooling) {
                              statusTooltipNotes.push(`係員を再配置中です（あと約${crowdGuidanceCooldownSec}秒）。`);
                            }
                            const buttonTitle = [choice.description, ...statusTooltipNotes]
                              .filter(Boolean)
                              .join('\n');

                            return (
                              <button
                                key={choice.id}
                                type="button"
                                className={`atos-mission-choice-btn${
                                  isDepleted
                                    ? ' is-depot-depleted'
                                    : isCooling
                                      ? ' is-depot-cooling'
                                      : ''
                                }`}
                                disabled={isDisabled}
                                onClick={() => onSelectChoice(mission.id, choice.id)}
                                aria-disabled={isDisabled || undefined}
                                title={buttonTitle || undefined}
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  alignItems: 'stretch',
                                  gap: 3,
                                  width: '100%',
                                  padding: '5px 8px',
                                  borderRadius: 3,
                                  backgroundColor: '#0E151E',
                                  border: `1px solid ${
                                    isDepleted ? '#5C262B' : '#253244'
                                  }`,
                                  color: '#E5ECF3',
                                  textAlign: 'left',
                                  opacity: isDisabled ? 0.65 : 1,
                                  cursor: isDisabled ? 'not-allowed' : 'pointer',
                                }}
                              >
                                <div
                                  className="atos-mission-choice-top"
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: 6,
                                  }}
                                >
                                  <span
                                    className="atos-mission-choice-label"
                                    style={{
                                      fontSize: 11,
                                      fontWeight: 700,
                                      color: '#E5ECF3',
                                      lineHeight: 1.25,
                                      minWidth: 0,
                                      flex: '1 1 auto',
                                    }}
                                  >
                                    {choice.label}
                                  </span>
                                  <span
                                    className="atos-mission-choice-tag"
                                    style={{
                                      padding: '0 4px',
                                      borderRadius: 2,
                                      backgroundColor: '#182230',
                                      border: '1px solid #384A62',
                                      color: '#CBD5E1',
                                      fontSize: 9,
                                      fontWeight: 700,
                                      whiteSpace: 'nowrap',
                                      flexShrink: 0,
                                    }}
                                  >
                                    {choice.tag}
                                  </span>
                                </div>
                                <div
                                  className="atos-mission-choice-rewards atos-mission-choice-metrics"
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    flexWrap: 'wrap',
                                    gap: 5,
                                    fontFamily: FONT_MONO,
                                    fontVariantNumeric: 'tabular-nums',
                                    fontSize: 9.5,
                                    fontWeight: 700,
                                    lineHeight: 1.25,
                                  }}
                                >
                                  <span
                                    className="atos-mission-choice-score"
                                    style={{ color: '#6EE7B7' }}
                                  >
                                    +{choice.rewardScore}pt
                                  </span>
                                  <span
                                    className="atos-mission-choice-trust"
                                    style={{
                                      color:
                                        choice.trustDelta > 0
                                          ? '#93C5FD'
                                          : choice.trustDelta < 0
                                            ? '#FCA5A5'
                                            : '#90A4B8',
                                    }}
                                  >
                                    {trustText}
                                  </span>
                                  {typeof choice.crowdReliefPct === 'number' &&
                                    choice.crowdReliefPct > 0 && (
                                      <span
                                        className="atos-mission-choice-crowd"
                                        style={{ color: '#5EEAD4' }}
                                      >
                                        混雑 -{choice.crowdReliefPct}%
                                      </span>
                                    )}
                                  {depotStatuses.map((ds) => {
                                    const dsMeta = DEPOT_STATUS_META[ds.tone];
                                    return (
                                      <span
                                        key={ds.depotId}
                                        className={`atos-mission-depot-pill tone-${ds.tone.toLowerCase()}`}
                                        title={ds.tooltip}
                                        style={{
                                          padding: '0 4px',
                                          borderRadius: 2,
                                          backgroundColor: dsMeta.bg,
                                          border: `1px solid ${dsMeta.border}`,
                                          color: dsMeta.color,
                                          fontSize: 9,
                                          fontWeight: 700,
                                          lineHeight: '14px',
                                          whiteSpace: 'nowrap',
                                        }}
                                      >
                                        {ds.label}
                                      </span>
                                    );
                                  })}
                                </div>
                                {choice.description && (
                                  <div
                                    className="atos-mission-choice-desc"
                                    style={{
                                      fontSize: 9.5,
                                      lineHeight: 1.35,
                                      color: '#90A4B8',
                                    }}
                                  >
                                    {choice.description}
                                  </div>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </section>
                  );
                })}

                {/* Stage 2 Settlement Verification Cards */}
                {settlementCards.map((m) => {
                  const s = m.settlement;
                  if (!s) return null;
                  const isAchieved = s.status === 'ACHIEVED';
                  const stDef = STATIONS[m.stationId];
                  return (
                    <section
                      key={`settle-${m.id}`}
                      className={`atos-settlement-card ${isAchieved ? 'is-achieved' : 'is-verifying'}`}
                      aria-label={isAchieved ? '現場効果達成' : '現場効果 検証中'}
                    >
                      <div className="atos-settlement-head">
                        <span className="atos-settlement-badge">
                          {isAchieved ? '✓ 現場効果達成' : '現場効果 検証中'}
                        </span>
                        <span className="atos-settlement-title">{m.title}</span>
                        {!isAchieved && (
                          <span className="atos-settlement-timer tabular">
                            {formatRemaining(s.remainingSec)}
                          </span>
                        )}
                      </div>
                      <div className="atos-settlement-goal">
                        <span>{s.goalLabel}</span>
                        {stDef && (
                          <button
                            type="button"
                            className="atos-settlement-station-btn"
                            onClick={() => onFocusStation(m.stationId)}
                          >
                            {stDef.nameJa}
                          </button>
                        )}
                      </div>
                      <div className="atos-settlement-track" aria-hidden="true">
                        <div
                          className="atos-settlement-fill"
                          style={{ width: `${Math.max(0, Math.min(100, s.progressPct))}%` }}
                        />
                      </div>
                      <div className="atos-settlement-foot tabular">
                        <span>{isAchieved ? s.resultSummary : s.currentValueLabel}</span>
                        <span className="atos-settlement-bonus">
                          {isAchieved
                            ? `+${s.bonusScore}pt 獲得済`
                            : `達成で +${s.bonusScore}pt / 信頼+${s.bonusTrust}`}
                        </span>
                      </div>
                    </section>
                  );
                })}
              </div>
            </>
          )}
        </aside>
      )}

      {/* 2. Assistant Advice Bar (Bottom-Left / Bottom-Center, above map legend) */}
      {!hideNavBar && (
        <div
          className={`atos-nav-bar ${assistantEnabled ? 'is-enabled' : 'is-disabled'}`}
          role="status"
          aria-live="polite"
          style={{
            position: 'absolute',
            left: 10,
            bottom: 48,
            maxWidth: 'min(680px, calc(100% - 20px))',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            padding: '4px 8px',
            borderRadius: 4,
            backgroundColor: 'rgba(14, 21, 30, 0.94)',
            border: '1px solid #253244',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.45)',
            pointerEvents: 'auto',
            minWidth: 0,
          }}
        >
          <span
            className="atos-nav-bar-badge"
            style={{
              padding: '1px 6px',
              borderRadius: 2,
              backgroundColor: assistantEnabled ? '#0F2536' : '#182230',
              border: `1px solid ${assistantEnabled ? '#1E5A82' : '#384A62'}`,
              color: assistantEnabled ? '#BAE6FD' : '#90A4B8',
              fontSize: 9.5,
              fontWeight: 700,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            副指令長
          </span>
          <span
            className="atos-nav-bar-text"
            title={navDisplayText}
            style={{
              fontSize: 10.5,
              color: assistantEnabled ? '#E5ECF3' : '#65798D',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              minWidth: 0,
              flex: '1 1 auto',
            }}
          >
            {navDisplayText}
          </span>
          <button
            type="button"
            className={`atos-nav-bar-toggle ${assistantEnabled ? 'is-on' : 'is-off'}`}
            onClick={() => onToggleAssistant(!assistantEnabled)}
            aria-pressed={assistantEnabled}
            style={{
              padding: '2px 7px',
              borderRadius: 3,
              backgroundColor: assistantEnabled ? '#15283A' : '#141D29',
              border: `1px solid ${assistantEnabled ? '#38BDF8' : '#253244'}`,
              color: assistantEnabled ? '#BAE6FD' : '#90A4B8',
              fontSize: 9.5,
              fontWeight: 700,
              fontFamily: FONT_MONO,
              whiteSpace: 'nowrap',
              flexShrink: 0,
              cursor: 'pointer',
            }}
          >
            {assistantEnabled ? 'ナビ ON' : 'ナビ OFF'}
          </button>
        </div>
      )}
    </div>
  );
};

export default MissionOverlay;
