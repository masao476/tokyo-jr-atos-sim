/**
 * TOKYO ATOS-23 — 3-Stage Safety Action Button (src/components/SafetyActionButton.tsx)
 *
 * Implements consistent physical safety gating across DispatchConsole, InterlockingView,
 * and NetworkMapView direct mini action bar:
 * - APPRENTICE: locked with clear remaining safety-check ETA; click notifies without executing.
 * - STANDARD: hazard-striped cover requiring a 0.8s continuous press to override.
 * - EXPERT: immediate red warning execution on single click.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { SafetyBlockerInfo } from '../sim/safety';
import type { SafetyGuardLevel } from '../sim/types';

export interface SafetyActionButtonProps {
  guardLevel: SafetyGuardLevel;
  fatalBlocker: SafetyBlockerInfo | null;
  remainingSec?: number | null;
  onExecute: () => void;
  onBlockedNotice?: (message: string) => void;
  className?: string;
  style?: React.CSSProperties;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  dataSafetyRole?: string;
  prefixLabel?: string;
  onMouseEnter?: React.MouseEventHandler<HTMLButtonElement>;
  onMouseLeave?: React.MouseEventHandler<HTMLButtonElement>;
  children: React.ReactNode;
}

const HOLD_DURATION_MS = 800;

export const SafetyActionButton: React.FC<SafetyActionButtonProps> = ({
  guardLevel,
  fatalBlocker,
  remainingSec,
  onExecute,
  onBlockedNotice,
  className = '',
  style,
  disabled = false,
  title,
  ariaLabel,
  dataSafetyRole,
  prefixLabel,
  onMouseEnter,
  onMouseLeave,
  children,
}) => {
  const [holdPct, setHoldPct] = useState(0);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number | null>(null);
  const completedRef = useRef(false);

  const stopHold = useCallback((showShortNotice: boolean) => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const wasHolding = startRef.current !== null;
    const didComplete = completedRef.current;
    startRef.current = null;
    completedRef.current = false;
    setHoldPct(0);
    if (showShortNotice && wasHolding && !didComplete && fatalBlocker) {
      onBlockedNotice?.(
        '⚠ 安全カバー作動：危険操作を強行するには0.8秒長押ししてください。',
      );
    }
  }, [fatalBlocker, onBlockedNotice]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const beginHold = useCallback(() => {
    if (disabled || !fatalBlocker || guardLevel !== 'STANDARD') return;
    if (startRef.current !== null) return;
    completedRef.current = false;
    startRef.current = performance.now();

    const step = (now: number) => {
      if (startRef.current === null) return;
      const elapsed = now - startRef.current;
      const pct = Math.min(100, (elapsed / HOLD_DURATION_MS) * 100);
      setHoldPct(pct);
      if (elapsed >= HOLD_DURATION_MS) {
        completedRef.current = true;
        startRef.current = null;
        rafRef.current = null;
        setHoldPct(0);
        onExecute();
        return;
      }
      rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
  }, [disabled, fatalBlocker, guardLevel, onExecute]);

  // Normal safe button
  if (!fatalBlocker) {
    return (
      <button
        type="button"
        className={className}
        style={style}
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        data-safety-role={dataSafetyRole}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onClick={onExecute}
      >
        {children}
      </button>
    );
  }

  const etaLabel =
    typeof remainingSec === 'number' && remainingSec > 0
      ? `（あと約${Math.max(1, Math.ceil(remainingSec / 60))}分）`
      : '';

  if (guardLevel === 'APPRENTICE') {
    return (
      <button
        type="button"
        className={`${className} atos-safety-btn is-locked`.trim()}
        style={style}
        disabled={disabled}
        aria-label={ariaLabel}
        data-safety-role={dataSafetyRole}
        data-safety-mode="APPRENTICE"
        title={`【見習い安全ロック】${fatalBlocker.title}${etaLabel} — 現場確認完了後に再開できます`}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onClick={() => {
          onBlockedNotice?.(
            `🔒 安全ロック作動：${fatalBlocker.title}${etaLabel}のため今は再開できません（上部で「標準/熟練」に切替可）。`,
          );
        }}
      >
        <span className="atos-safety-label">
          🔒 {prefixLabel ? `${prefixLabel} · ` : ''}安全確認中{etaLabel}
        </span>
      </button>
    );
  }

  if (guardLevel === 'STANDARD') {
    return (
      <button
        type="button"
        className={`${className} atos-safety-btn is-cover`.trim()}
        style={style}
        disabled={disabled}
        aria-label={ariaLabel}
        data-safety-role={dataSafetyRole}
        data-safety-mode="STANDARD"
        title={`⛔ ${fatalBlocker.title} — 誤操作防止のため0.8秒長押しで強行実行（強行すると重大保安事故）`}
        onMouseEnter={onMouseEnter}
        onMouseLeave={(e) => {
          stopHold(false);
          onMouseLeave?.(e);
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          beginHold();
        }}
        onPointerUp={() => stopHold(true)}
        onPointerCancel={() => stopHold(false)}
        onPointerLeave={() => stopHold(false)}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            if (!e.repeat) beginHold();
          }
        }}
        onKeyUp={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            stopHold(true);
          }
        }}
        onClick={(e) => {
          // Pointer/key handlers drive execution; ignore bare click events
          e.preventDefault();
        }}
      >
        <span
          className="atos-safety-cover-bar"
          style={{ width: `${holdPct}%` }}
          aria-hidden="true"
        />
        <span className="atos-safety-label">
          {holdPct > 0
            ? `${prefixLabel ? `${prefixLabel} ` : ''}強行中 ${Math.round(holdPct)}%`
            : `${prefixLabel ? `${prefixLabel} · ` : ''}長押し0.8秒で強行`}
        </span>
      </button>
    );
  }

  // EXPERT mode: immediate execution with explicit red warning
  return (
    <button
      type="button"
      className={`${className} atos-safety-btn is-expert`.trim()}
      style={style}
      disabled={disabled}
      aria-label={ariaLabel}
      data-safety-role={dataSafetyRole}
      data-safety-mode="EXPERT"
      title={`⛔ ${fatalBlocker.title} — 熟練モード：1クリックで即実行（重大保安事故に注意）`}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={onExecute}
    >
      <span className="atos-safety-label">⛔ {children}</span>
    </button>
  );
};

export default SafetyActionButton;
