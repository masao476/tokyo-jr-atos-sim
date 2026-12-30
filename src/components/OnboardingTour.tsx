/**
 * TOKYO ATOS-23 — Interactive 3-Step Onboarding Tour (Upgrade v4 Wave V4-3)
 * (src/components/OnboardingTour.tsx)
 *
 * Non-blocking floating control-room guide rendered alongside the live map,
 * mission dock, and right dispatch console so players can operate directly
 * while stepping through the first three actions.
 */

import React from 'react';

export interface OnboardingTourStepProgress {
  hasActiveMission: boolean;
  hasIssuedDispatch: boolean;
  hasOpenedInterlockingOrExtra: boolean;
}

export interface OnboardingTourProps {
  open: boolean;
  step: number; // 0 | 1 | 2
  onNext: () => void;
  onPrev: () => void;
  onSkip: () => void;
  onComplete: () => void;
  onJumpToEvent?: () => void;
  stepProgress?: OnboardingTourStepProgress;
}

const TOTAL_STEPS = 3;

const FONT_SANS =
  'var(--atos-font-sans, "Hiragino Kaku Gothic ProN", "BIZ UDGothic", "Yu Gothic UI", "Yu Gothic", "Meiryo", system-ui, sans-serif)';
const FONT_MONO =
  'var(--atos-font-mono, "SFMono-Regular", Consolas, "Liberation Mono", "DejaVu Sans Mono", ui-monospace, monospace)';

const COLOR_SURFACE_DARK = '#0E151E';
const COLOR_SURFACE_BAR = '#141D29';
const COLOR_BORDER = '#253244';
const COLOR_TEXT = '#E5ECF3';
const COLOR_TEXT_SUB = '#90A4B8';
const COLOR_TEXT_MUTED = '#65798D';

const COLOR_INFO = '#38BDF8';
const COLOR_INFO_SOFT = '#BAE6FD';
const COLOR_INFO_BG = '#0F2536';
const COLOR_INFO_BORDER = '#1E5A82';

const COLOR_OK = '#22C55E';
const COLOR_OK_SOFT = '#6EE7B7';
const COLOR_OK_BG = '#0E2418';
const COLOR_OK_BORDER = '#1E6039';

const COLOR_DANGER = '#EF4444';
const COLOR_DANGER_SOFT = '#FCA5A5';
const COLOR_DANGER_BG = '#2B1216';
const COLOR_DANGER_BORDER = '#8F262E';

const STEP_META: ReadonlyArray<{ index: 0 | 1 | 2; tag: string; title: string }> = [
  { index: 0, tag: 'STEP 1', title: '現場の要請と混雑を見てみよう' },
  { index: 1, tag: 'STEP 2', title: '路線×方向で抑止・または2択決断しよう' },
  { index: 2, tag: 'STEP 3', title: '一発アウト保安ルール＆保安装置・連動盤' },
];

const kbdStyle: React.CSSProperties = {
  display: 'inline-block',
  padding: '0 4px',
  marginLeft: 2,
  marginRight: 2,
  borderRadius: 2,
  backgroundColor: COLOR_SURFACE_DARK,
  border: `1px solid ${COLOR_BORDER}`,
  color: COLOR_INFO_SOFT,
  fontFamily: FONT_MONO,
  fontSize: 9.5,
  fontWeight: 700,
  lineHeight: 1.45,
  verticalAlign: 'baseline',
};

const strongTextStyle: React.CSSProperties = {
  color: COLOR_TEXT,
  fontWeight: 700,
};

const listContainerStyle: React.CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  listStyle: 'none',
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  backgroundColor: COLOR_SURFACE_BAR,
  border: `1px solid ${COLOR_BORDER}`,
  borderRadius: 3,
};

const listItemStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 6,
  fontSize: 11,
  lineHeight: 1.5,
  color: COLOR_TEXT_SUB,
};

const bulletMarkStyle: React.CSSProperties = {
  flex: '0 0 auto',
  width: 4,
  height: 4,
  marginTop: 6.5,
  borderRadius: 1,
  backgroundColor: COLOR_INFO,
};

const statusChipBaseStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '5px 8px',
  borderRadius: 2,
  fontSize: 10.5,
  fontWeight: 700,
  lineHeight: 1.35,
};

function renderStatusChip(done: boolean, doneText: string, pendingText: string): React.ReactElement {
  return (
    <div
      className={`atos-tour-status ${done ? 'is-done' : 'is-pending'}`}
      style={{
        ...statusChipBaseStyle,
        backgroundColor: done ? COLOR_OK_BG : COLOR_SURFACE_BAR,
        border: `1px solid ${done ? COLOR_OK_BORDER : COLOR_BORDER}`,
        color: done ? COLOR_OK_SOFT : COLOR_TEXT_SUB,
      }}
    >
      <span>{done ? `☑ ${doneText}` : `○ ${pendingText}`}</span>
    </div>
  );
}

export const OnboardingTour: React.FC<OnboardingTourProps> = ({
  open,
  step,
  onNext,
  onPrev,
  onSkip,
  onComplete,
  onJumpToEvent,
  stepProgress,
}) => {
  if (!open) return null;

  const safeStep = Math.max(0, Math.min(TOTAL_STEPS - 1, Math.floor(step)));
  const meta = STEP_META[safeStep] ?? STEP_META[0];
  const isFirstStep = safeStep === 0;
  const isLastStep = safeStep === TOTAL_STEPS - 1;

  const hasActiveMission = Boolean(stepProgress?.hasActiveMission);
  const hasIssuedDispatch = Boolean(stepProgress?.hasIssuedDispatch);
  const hasOpenedInterlockingOrExtra = Boolean(stepProgress?.hasOpenedInterlockingOrExtra);

  const stepDoneFlags: ReadonlyArray<boolean> = [
    hasActiveMission,
    hasIssuedDispatch,
    hasOpenedInterlockingOrExtra,
  ];

  const topAccentColor = isLastStep ? COLOR_DANGER : COLOR_INFO;

  return (
    <div
      className="atos-tour-overlay"
      style={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 45,
      }}
    >
      <section
        className={`atos-tour-card is-step-${safeStep}`}
        role="dialog"
        aria-modal="false"
        aria-label="初回3手体験ガイド"
        style={{
          position: 'fixed',
          left: 'clamp(12px, 288px, calc(100vw - 402px))',
          bottom: 56,
          width: 390,
          maxWidth: 'calc(100vw - 380px)',
          pointerEvents: 'auto',
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: COLOR_SURFACE_DARK,
          border: `1px solid ${COLOR_BORDER}`,
          borderTop: `2px solid ${topAccentColor}`,
          borderRadius: 4,
          color: COLOR_TEXT,
          fontFamily: FONT_SANS,
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.62)',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <header
          className="atos-tour-header"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 12px',
            backgroundColor: COLOR_SURFACE_BAR,
            borderBottom: `1px solid ${COLOR_BORDER}`,
          }}
        >
          <div
            className="atos-tour-header-left"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              minWidth: 0,
            }}
          >
            <span
              className="atos-tour-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '2px 6px',
                borderRadius: 2,
                backgroundColor: COLOR_INFO_BG,
                border: `1px solid ${COLOR_INFO_BORDER}`,
                color: COLOR_INFO_SOFT,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: '0.03em',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              初回3手体験ガイド
            </span>

            <div
              className="atos-tour-progress"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                minWidth: 0,
              }}
            >
              <span
                className="atos-tour-step-label"
                style={{
                  fontFamily: FONT_MONO,
                  fontVariantNumeric: 'tabular-nums',
                  fontSize: 10,
                  fontWeight: 700,
                  color: COLOR_TEXT_SUB,
                  whiteSpace: 'nowrap',
                }}
              >
                Step {safeStep + 1} / {TOTAL_STEPS}
              </span>
              <span
                className="atos-tour-dots"
                aria-hidden="true"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                }}
              >
                {[0, 1, 2].map((idx) => {
                  const isActive = idx === safeStep;
                  const isDone = Boolean(stepDoneFlags[idx]);
                  const barColor = isActive
                    ? isLastStep
                      ? COLOR_DANGER
                      : COLOR_INFO
                    : isDone
                      ? COLOR_OK
                      : COLOR_BORDER;

                  return (
                    <span
                      key={idx}
                      className={`atos-tour-dot${isActive ? ' is-active' : ''}${isDone ? ' is-done' : ''}${isActive && isLastStep ? ' is-danger' : ''}`}
                      style={{
                        width: isActive ? 16 : 10,
                        height: 4,
                        borderRadius: 1,
                        backgroundColor: barColor,
                        display: 'inline-block',
                        transition: 'width 140ms ease, background-color 140ms ease',
                      }}
                    />
                  );
                })}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="atos-tour-skip"
            onClick={onSkip}
            style={{
              padding: '2px 8px',
              borderRadius: 2,
              backgroundColor: 'transparent',
              border: `1px solid ${COLOR_BORDER}`,
              color: COLOR_TEXT_SUB,
              fontFamily: FONT_SANS,
              fontSize: 10,
              fontWeight: 600,
              whiteSpace: 'nowrap',
              flexShrink: 0,
              cursor: 'pointer',
            }}
          >
            スキップ
          </button>
        </header>

        {/* Body */}
        <div
          className="atos-tour-body"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 9,
            padding: '11px 12px',
            backgroundColor: COLOR_SURFACE_DARK,
          }}
        >
          <div
            className="atos-tour-title-row"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              minWidth: 0,
            }}
          >
            <span
              className="atos-tour-step-tag"
              style={{
                padding: '1px 5px',
                borderRadius: 2,
                backgroundColor: isLastStep ? COLOR_DANGER_BG : COLOR_SURFACE_BAR,
                border: `1px solid ${isLastStep ? COLOR_DANGER_BORDER : COLOR_BORDER}`,
                color: isLastStep ? COLOR_DANGER_SOFT : COLOR_INFO,
                fontFamily: FONT_MONO,
                fontSize: 9.5,
                fontWeight: 700,
                letterSpacing: '0.04em',
                flexShrink: 0,
              }}
            >
              {meta.tag}
            </span>
            <h2
              className="atos-tour-title"
              style={{
                margin: 0,
                fontSize: 13,
                fontWeight: 700,
                lineHeight: 1.35,
                color: COLOR_TEXT,
                minWidth: 0,
              }}
            >
              {meta.title}
            </h2>
          </div>

          {safeStep === 0 && (
            <div
              className="atos-tour-section"
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <ul className="atos-tour-list" style={listContainerStyle}>
                <li className="atos-tour-list-item" style={listItemStyle}>
                  <span style={bulletMarkStyle} aria-hidden="true" />
                  <span>
                    マップ上の駅マーカー横に出る<strong style={strongTextStyle}>「ホーム混雑ゲージ」</strong>を確認しましょう。65%超で乗降遅延が連鎖し、100%に達すると<strong style={strongTextStyle}>「入場規制」</strong>が発動します。
                  </span>
                </li>
                <li className="atos-tour-list-item" style={listItemStyle}>
                  <span style={bulletMarkStyle} aria-hidden="true" />
                  <span>
                    上部コマンドバーの<strong style={strongTextStyle}>「⏭ 次事象」</strong>
                    <kbd className="atos-tour-kbd" style={kbdStyle}>F</kbd>
                    を押すと、次の現場要請・障害発生まで早送りして自動で1x速度に戻ります。
                  </span>
                </li>
              </ul>

              {onJumpToEvent && (
                <div
                  className="atos-tour-inline-action"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
                >
                  <button
                    type="button"
                    className="atos-tour-inline-btn"
                    onClick={onJumpToEvent}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '5px 10px',
                      borderRadius: 3,
                      backgroundColor: COLOR_INFO_BG,
                      border: `1px solid ${COLOR_INFO_BORDER}`,
                      color: COLOR_INFO_SOFT,
                      fontFamily: FONT_SANS,
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    <span>⏭ 次事象へ進む</span>
                  </button>
                  <span style={{ fontSize: 10, color: COLOR_TEXT_MUTED }}>
                    そのままマップや右盤も操作できます
                  </span>
                </div>
              )}

              {renderStatusChip(
                hasActiveMission,
                '達成: 指令要請を受信済み',
                'まず要請を起こしてみよう'
              )}
            </div>
          )}

          {safeStep === 1 && (
            <div
              className="atos-tour-section"
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <ul className="atos-tour-list" style={listContainerStyle}>
                <li className="atos-tour-list-item" style={listItemStyle}>
                  <span style={bulletMarkStyle} aria-hidden="true" />
                  <span>
                    駅・駅間を選ぶと右盤で<strong style={strongTextStyle}>「抑止（一時停止）」</strong>を<strong style={strongTextStyle}>路線×方向</strong>単位で指定できます（例：<strong style={strongTextStyle}>「山手 外回り」だけ抑止</strong>して他系統を通す）。
                  </span>
                </li>
                <li className="atos-tour-list-item" style={listItemStyle}>
                  <span style={bulletMarkStyle} aria-hidden="true" />
                  <span>
                    要請カードの<strong style={strongTextStyle}>2択決断</strong>は定時性・混雑・信頼度が相反するトレードオフ判断です。現場に合わせて選びましょう。
                  </span>
                </li>
                <li className="atos-tour-list-item" style={listItemStyle}>
                  <span style={bulletMarkStyle} aria-hidden="true" />
                  <span>
                    <strong style={strongTextStyle}>「手動で対応する」</strong>を選ぶと<strong style={strongTextStyle}>2ステップの手動チェックリスト</strong>が開き、実操作で完遂するとボーナス＆コンボが加算されます。
                  </span>
                </li>
              </ul>

              {renderStatusChip(
                hasIssuedDispatch,
                '達成: 指令を1回実行済み',
                '抑止・または2択決断を実行してみよう'
              )}
            </div>
          )}

          {safeStep === 2 && (
            <div
              className="atos-tour-section"
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <div
                className="atos-tour-alert atos-tour-alert--danger"
                role="alert"
                style={{
                  padding: '8px 10px',
                  borderRadius: 3,
                  backgroundColor: COLOR_DANGER_BG,
                  border: `1px solid ${COLOR_DANGER_BORDER}`,
                  borderLeft: `3px solid ${COLOR_DANGER}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div
                  className="atos-tour-alert-title"
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    lineHeight: 1.42,
                    color: COLOR_DANGER_SOFT,
                  }}
                >
                  ⛔ 現場確認中・再開厳禁 の区間/駅を強行再開すると、即座に「重大保安事故・業務停止（一発アウト）」になります！
                </div>
                <div
                  className="atos-tour-alert-body"
                  style={{
                    fontSize: 10.5,
                    lineHeight: 1.45,
                    color: COLOR_TEXT,
                  }}
                >
                  駅長・車掌の「安全確認完了」無線を受けてから 25km/h 安全確認付きで再開してください。
                </div>
              </div>

              <div
                className="atos-tour-ref-grid"
                style={{
                  backgroundColor: COLOR_SURFACE_BAR,
                  border: `1px solid ${COLOR_BORDER}`,
                  borderRadius: 3,
                  overflow: 'hidden',
                }}
              >
                <div
                  className="atos-tour-ref-row"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '104px 1fr',
                    gap: 8,
                    padding: '6px 9px',
                    borderBottom: `1px solid ${COLOR_BORDER}`,
                    alignItems: 'center',
                  }}
                >
                  <span
                    className="atos-tour-ref-label"
                    style={{
                      fontFamily: FONT_MONO,
                      fontSize: 10,
                      fontWeight: 700,
                      color: COLOR_INFO_SOFT,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    D-ATC / CS-ATC
                  </span>
                  <span
                    className="atos-tour-ref-text"
                    style={{ fontSize: 10.5, color: COLOR_TEXT_SUB, lineHeight: 1.4 }}
                  >
                    数字速度 <strong style={{ ...strongTextStyle, fontFamily: FONT_MONO }}>00〜90</strong> vs{' '}
                    <strong style={{ ...strongTextStyle, fontFamily: FONT_MONO }}>ATS-P</strong>（5現示色灯{' '}
                    <strong style={{ ...strongTextStyle, fontFamily: FONT_MONO }}>G〜R</strong>）
                  </span>
                </div>

                <div
                  className="atos-tour-ref-row"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '104px 1fr',
                    gap: 8,
                    padding: '6px 9px',
                    borderBottom: `1px solid ${COLOR_BORDER}`,
                    alignItems: 'center',
                  }}
                >
                  <span
                    className="atos-tour-ref-label"
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: COLOR_TEXT,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    臨時出区
                  </span>
                  <span
                    className="atos-tour-ref-text"
                    style={{ fontSize: 10.5, color: COLOR_TEXT_SUB, lineHeight: 1.4 }}
                  >
                    予備編成を投入（<strong style={strongTextStyle}>60秒準備時間</strong>・クールダウン中は同基地から再出区不可）
                  </span>
                </div>

                <div
                  className="atos-tour-ref-row"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '104px 1fr',
                    gap: 8,
                    padding: '6px 9px',
                    alignItems: 'center',
                  }}
                >
                  <span
                    className="atos-tour-ref-label"
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: COLOR_TEXT,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    電子連動盤
                    <kbd className="atos-tour-kbd" style={kbdStyle}>I</kbd>
                  </span>
                  <span
                    className="atos-tour-ref-text"
                    style={{ fontSize: 10.5, color: COLOR_TEXT_SUB, lineHeight: 1.4 }}
                  >
                    主要15拠点で手動進路鎖錠・転轍機・信号赤固定抑止・優先制御を操作
                  </span>
                </div>
              </div>

              {renderStatusChip(
                hasOpenedInterlockingOrExtra,
                '達成: 連動盤または臨時出区を体験済み',
                '連動盤 (I) または臨時出区を体験してみよう'
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <footer
          className="atos-tour-footer"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 12px',
            backgroundColor: COLOR_SURFACE_BAR,
            borderTop: `1px solid ${COLOR_BORDER}`,
          }}
        >
          <button
            type="button"
            className="atos-tour-btn atos-tour-btn--secondary"
            onClick={onPrev}
            disabled={isFirstStep}
            style={{
              padding: '5px 10px',
              borderRadius: 3,
              backgroundColor: 'transparent',
              border: `1px solid ${COLOR_BORDER}`,
              color: isFirstStep ? COLOR_TEXT_MUTED : COLOR_TEXT_SUB,
              fontFamily: FONT_SANS,
              fontSize: 11,
              fontWeight: 600,
              opacity: isFirstStep ? 0.45 : 1,
              cursor: isFirstStep ? 'not-allowed' : 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            ← 戻る
          </button>

          <span
            className="atos-tour-footer-count"
            style={{
              fontFamily: FONT_MONO,
              fontVariantNumeric: 'tabular-nums',
              fontSize: 10,
              color: COLOR_TEXT_MUTED,
              whiteSpace: 'nowrap',
            }}
          >
            {safeStep + 1} / {TOTAL_STEPS}
          </span>

          {isLastStep ? (
            <button
              type="button"
              className="atos-tour-btn atos-tour-btn--complete"
              onClick={onComplete}
              style={{
                padding: '5px 12px',
                borderRadius: 3,
                backgroundColor: '#166534',
                border: `1px solid ${COLOR_OK}`,
                color: '#F0FDF4',
                fontFamily: FONT_SANS,
                fontSize: 11,
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              指令業務を開始！
            </button>
          ) : (
            <button
              type="button"
              className="atos-tour-btn atos-tour-btn--primary"
              onClick={onNext}
              style={{
                padding: '5px 12px',
                borderRadius: 3,
                backgroundColor: COLOR_INFO_BG,
                border: `1px solid ${COLOR_INFO}`,
                color: COLOR_INFO_SOFT,
                fontFamily: FONT_SANS,
                fontSize: 11,
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              次へ →
            </button>
          )}
        </footer>
      </section>
    </div>
  );
};

export default OnboardingTour;
