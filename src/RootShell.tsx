/**
 * TOKYO ATOS-23 — Top-Level Mode Switcher Shell (src/RootShell.tsx)
 *
 * Persists user choice between:
 * - 'LITE': Beginner ATC-style "ぼくは鉄道指令員" mode (default for approachable onboarding)
 * - 'PRO':  Full 11-line Tokyo 23-ward ATOS-23 professional dispatch console
 */

import React, { useCallback, useState } from 'react';
import { App } from './App';
import { LiteApp } from './lite/LiteApp';

type AppMode = 'LITE' | 'PRO';

const APP_MODE_STORAGE_KEY = 'tokyo-atos-23-app-mode-v1';

function loadInitialAppMode(): AppMode {
  try {
    const raw = window.localStorage.getItem(APP_MODE_STORAGE_KEY);
    if (raw === 'PRO' || raw === 'LITE') return raw;
    return 'LITE';
  } catch {
    return 'LITE';
  }
}

function saveAppMode(mode: AppMode): void {
  try {
    window.localStorage.setItem(APP_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

export const RootShell: React.FC = () => {
  const [appMode, setAppMode] = useState<AppMode>(() => loadInitialAppMode());

  const switchMode = useCallback((next: AppMode) => {
    saveAppMode(next);
    setAppMode(next);
  }, []);

  if (appMode === 'LITE') {
    return <LiteApp onSwitchToPro={() => switchMode('PRO')} />;
  }

  return <App onSwitchToLite={() => switchMode('LITE')} />;
};

export default RootShell;
