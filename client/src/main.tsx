import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './components/AuthGate';
import LegalPage, { getLegalPageForPath } from './components/LegalPages';
import { NoteRecordingProvider } from './components/NoteRecordingProvider';
import { initSessionReplay } from './utils/sessionReplay';
import { agentBrowserViewSession } from './utils/agentBrowserView';
import { watchTheme } from './theme/themePreference';
import './index.css';

const SessionBrowserPane = lazy(() => import('./components/SessionBrowserPane'));
const agentBrowserSession = agentBrowserViewSession();

// Session replay records by default (sample rate 1) and only stops when an
// operator dials VITE_SESSION_REPLAY_SAMPLE_RATE down or the user toggles it off
// via the localStorage override. Fire-and-forget — a failure here must never
// block app render. The live Agent browser page is only a stream of frames.
if (!agentBrowserSession) initSessionReplay().catch(() => {});

watchTheme();

const rootEl = document.getElementById('root');
const legalPage = getLegalPageForPath(window.location.pathname);
if (rootEl && legalPage) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <LegalPage kind={legalPage} />
    </React.StrictMode>,
  );
} else if (rootEl && agentBrowserSession) {
  // No sign-in gate: the app page beside it is signed in and shares its storage.
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <Suspense fallback={null}>
        <SessionBrowserPane sessionId={agentBrowserSession} fill />
      </Suspense>
    </React.StrictMode>,
  );
} else if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <AuthGate>
        <NoteRecordingProvider>
          <App />
        </NoteRecordingProvider>
      </AuthGate>
    </React.StrictMode>,
  );
}
