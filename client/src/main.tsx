import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './components/AuthGate';
import ConnectFirstScreen from './components/ConnectFirstScreen';
import LegalPage, { getLegalPageForPath } from './components/LegalPages';
import { NoteRecordingProvider } from './components/NoteRecordingProvider';
import { initSessionReplay } from './utils/sessionReplay';
import './index.css';

// Session replay records by default (sample rate 1) and only stops when an
// operator dials VITE_SESSION_REPLAY_SAMPLE_RATE down or the user toggles it off
// via the localStorage override. Fire-and-forget — a failure here must never
// block app render.
initSessionReplay().catch(() => {});

const rootEl = document.getElementById('root');
const legalPage = getLegalPageForPath(window.location.pathname);
if (rootEl && legalPage) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <LegalPage kind={legalPage} />
    </React.StrictMode>,
  );
} else if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <AuthGate>
        <ConnectFirstScreen>
          <NoteRecordingProvider>
            <App />
          </NoteRecordingProvider>
        </ConnectFirstScreen>
      </AuthGate>
    </React.StrictMode>,
  );
}
