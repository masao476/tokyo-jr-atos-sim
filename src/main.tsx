/**
 * TOKYO ATOS-23 — Application Entrypoint (src/main.tsx)
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/panels.css';
import './styles/lite.css';
import { RootShell } from './RootShell';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <StrictMode>
    <RootShell />
  </StrictMode>,
);
