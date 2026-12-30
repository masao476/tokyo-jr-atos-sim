/**
 * TOKYO ATOS-23 — Dispatch Mission Dock & Assistant Advice Bar
 * (src/components/MissionOverlay.tsx)
 *
 * Non-blocking center-stage overlay displaying active dispatch mission requests
 * (top-right, max 2 visible cards) and the compact assistant advice bar (bottom-left).
 * Matte JR East ATOS control-room palette; zero external assets.
 */

import React, { useState } from 'react';
import { LINES } from '../sim/data/lines';
import { STATIONS } from '../sim/data/stations';
import type { DispatchMission, MissionUrgency, SpeechQueueItem } from '../sim/types';

export interface MissionOverlayProps {
  missions: DispatchMission[];
  assistantAdvice: string | null;
  assistantEnabled: boolean;
  onToggleAssistant: (enabled: boolean) => void;
  onSelectChoice: (missionId: string, choiceId: string) => void;
  onFocusStation: (stationId: string) => void;
  onSpeakText: (text: string, role?: SpeechQueueItem['speakerRole']) => void;
  voiceEnabled: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  hideNavBar?: boolean;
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

const FONT_MONO =
  '"SFMono-Regular", Consolas, "Liberation Mono", "DejaVu Sans Mono", ui-monospace, monospace';

export const MissionOverlay: React.FC<MissionOverlayProps> = ({
  missions,
  assistantAdvice,
  assistantEnabled,
  onToggleAssistant,
  onSelectChoice,
  onFocusStation,
  onSpeakText,
  voiceEnabled,
  collapsed,
  onToggleCollapsed,
  hideNavBar = false,
}) => {
  const [internalCollapsed, setInternalCollapsed] = useState(false);

  const isCollapsed = collapsed ?? internalCollapsed;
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
      const rankDiff = URGENCY_RANK[b.urgency] - URGENCY_RANK[a.urgency];
      if (rankDiff !== 0) return rankDiff;
      return a.remainingSec - b.remainingSec;
    });

  const visibleMissions = activeMissions.slice(0, 2);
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
      {/* 1. Mission Dock (Top-Right, below map toolbar) */}
      {activeMissions.length > 0 && (
        <aside
          className={`atos-mission-dock ${isCollapsed ? 'is-collapsed' : 'is-expanded'}`}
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
                要請 {activeMissions.length}件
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
                    <span
                      className="atos-mission-queue-badge"
                      style={{
                        padding: '1px 5px',
                        borderRadius: 3,
                        backgroundColor: '#182230',
                        border: '1px solid #384A62',
                        color: '#CBD5E1',
                        fontSize: 9.5,
                        fontWeight: 700,
                        fontFamily: FONT_MONO,
                        fontVariantNumeric: 'tabular-nums',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      +{overflowCount}件待機
                    </span>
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
                  const isMidTime = !isLowTime && pct <= 50;
                  const timerColor = isLowTime
                    ? '#FCA5A5'
                    : isMidTime
                      ? '#FCD34D'
                      : '#CBD5E1';
                  const barColor = isLowTime ? '#EF4444' : meta.stripe;
                  const isTracking = mission.status === 'MANUAL_TRACKING';
                  const speechRole: SpeechQueueItem['speakerRole'] =
                    mission.urgency === 'CRITICAL' ? 'EMERGENCY' : 'STATION';

                  return (
                    <section
                      key={mission.id}
                      className={`atos-mission-card urgency-${mission.urgency} ${
                        isTracking ? 'is-manual-tracking' : ''
                      }`}
                      aria-label={`指令要請: ${mission.title}`}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '8px 9px',
                        borderRadius: 4,
                        backgroundColor: '#141D29',
                        border: '1px solid #253244',
                        borderLeft: `3px solid ${meta.stripe}`,
                        boxShadow: '0 6px 18px rgba(0, 0, 0, 0.52)',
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
                              maxWidth: 140,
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

                      {/* Optional Assistant Hint */}
                      {assistantEnabled && mission.assistantHint && (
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
                            副指令長ヒント
                          </span>
                          <span className="atos-mission-hint-text" style={{ minWidth: 0 }}>
                            {mission.assistantHint}
                          </span>
                        </div>
                      )}

                      {/* Choices or Manual Tracking Banner */}
                      {isTracking ? (
                        <div
                          className="atos-mission-tracking-banner"
                          role="status"
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '6px 8px',
                            borderRadius: 3,
                            backgroundColor: '#0F2536',
                            border: '1px solid #1E5A82',
                            borderLeft: '2px solid #38BDF8',
                            color: '#BAE6FD',
                            fontSize: 10.5,
                            fontWeight: 700,
                            lineHeight: 1.35,
                          }}
                        >
                          <span
                            className="atos-mission-tracking-dot"
                            aria-hidden="true"
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: '50%',
                              backgroundColor: '#38BDF8',
                              flexShrink: 0,
                            }}
                          />
                          <span>手動対応追跡中：対象へ直接指令を実行するとボーナス獲得！</span>
                        </div>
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
                            return (
                              <button
                                key={choice.id}
                                type="button"
                                className="atos-mission-choice-btn"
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
                                  backgroundColor: '#0E151E',
                                  border: '1px solid #253244',
                                  color: '#E5ECF3',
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
                                  <div
                                    className="atos-mission-choice-title-wrap"
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 4,
                                      minWidth: 0,
                                    }}
                                  >
                                    <span
                                      className="atos-mission-choice-label"
                                      style={{
                                        fontSize: 11,
                                        fontWeight: 700,
                                        color: '#E5ECF3',
                                        lineHeight: 1.25,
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
                                    className="atos-mission-choice-rewards"
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: 4,
                                      fontFamily: FONT_MONO,
                                      fontVariantNumeric: 'tabular-nums',
                                      fontSize: 9.5,
                                      fontWeight: 700,
                                      whiteSpace: 'nowrap',
                                      flexShrink: 0,
                                    }}
                                  >
                                    <span style={{ color: '#6EE7B7' }}>
                                      +{choice.rewardScore}pt
                                    </span>
                                    <span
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
                                  </div>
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
