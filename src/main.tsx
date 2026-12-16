import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { initPwaUpdater } from './lib/pwaUpdate';

// Register PWA Service Worker with walk-safe updates (never reloads mid-walk)
initPwaUpdater();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
