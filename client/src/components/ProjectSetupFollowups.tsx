import { useEffect, useRef, useState } from 'react';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';
import { getApiBase, getAuthHeaders } from '../utils/connection';
import { analysisApplyPlan, githubPatchFromDetect } from '../utils/projectSetupFollowups';

async function postJson(pathname: string, body: unknown): Promise<any> {
  const res = await fetch(`${getApiBase()}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

/**
 * Local desktop app only: setup steps that Open Folder skips, offered on a
 * folder project's settings. Analyze runs the same analysis as the Open
 * Project wizard and applies its commands and Hub context files; Connect
 * GitHub links the repo found in the folder's git remote.
 */
export default function ProjectSetupFollowups({ project, onProjectsChange, showToast }: any) {
  const [analyzing, setAnalyzing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const analyzeIdRef = useRef<string | null>(null);
  const projectRef = useRef(project);
  projectRef.current = project;

  useEffect(() => {
    const handler = async (e: any) => {
      const data = e.detail;
      if (!data?.analyzeId || data.analyzeId !== analyzeIdRef.current) return;
      if (data.type === 'analyze-error') {
        analyzeIdRef.current = null;
        setAnalyzing(false);
        setStatus(data.error || 'Analysis failed.');
        return;
      }
      if (data.type !== 'analyze-complete') return;
      analyzeIdRef.current = null;
      const current = projectRef.current;
      const plan = analysisApplyPlan(data.result);
      const devAgentId = current?.agents?.find((a: any) => a.role === 'dev')?.id;
      try {
        if (plan.commands) await api.updateProject(current.id, { commands: plan.commands });
        if (devAgentId) {
          for (const file of plan.contextFiles) {
            await api.saveContext(devAgentId, file.filename, file.content);
          }
        }
        const applied = [
          plan.commands ? 'commands' : null,
          devAgentId && plan.contextFiles.length
            ? plan.contextFiles.map((f) => f.filename).join(', ')
            : null,
        ].filter(Boolean);
        setStatus(
          applied.length
            ? `Analysis applied: ${applied.join('; ')}.`
            : 'Analysis found nothing to apply.',
        );
        onProjectsChange?.();
      } catch (err: any) {
        setStatus(err?.message || 'Could not apply the analysis.');
      } finally {
        setAnalyzing(false);
      }
    };
    window.addEventListener('analyze-ws', handler);
    return () => window.removeEventListener('analyze-ws', handler);
  }, [onProjectsChange]);

  if (!isLocalBundledDeployment() || !project || project.mode === 'workflow') return null;
  if (project.workInPlace !== true) return null;

  const analyze = async () => {
    setAnalyzing(true);
    setStatus('Analyzing the folder…');
    try {
      const { analyzeId } = await postJson('/projects/analyze', { cwd: project.cwd });
      analyzeIdRef.current = analyzeId;
    } catch (err: any) {
      setAnalyzing(false);
      setStatus(err?.message || 'Analysis failed.');
    }
  };

  const connectGitHub = async () => {
    setConnecting(true);
    setStatus(null);
    try {
      const detect = await postJson('/github/detect-repo', { cwd: project.cwd });
      const patch = githubPatchFromDetect(detect);
      if (!patch) {
        setStatus('No GitHub remote found in this folder. Add an origin on github.com first.');
        return;
      }
      await api.updateProject(project.id, patch);
      setStatus(`Connected ${patch.githubRepo}.`);
      onProjectsChange?.();
    } catch (err: any) {
      showToast?.(String(err?.message || err || 'Failed to connect GitHub'), 'error');
    } finally {
      setConnecting(false);
    }
  };

  const buttonClass =
    'px-3 py-1.5 rounded-lg border border-gray-700 bg-gray-800 text-xs text-gray-200 hover:bg-gray-700 disabled:opacity-50';

  return (
    <div className="space-y-2" data-testid={`project-setup-followups-${project.id}`}>
      <div>
        <span className="text-sm text-gray-200">Optional setup</span>
        <p className="text-xs text-gray-500">
          Opening a folder skips analysis and GitHub. Run them here whenever you want.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={analyze}
          disabled={analyzing}
          data-testid={`project-analyze-${project.id}`}
          className={buttonClass}
        >
          {analyzing ? 'Analyzing…' : 'Analyze project'}
        </button>
        {!project.githubRepo && (
          <button
            type="button"
            onClick={connectGitHub}
            disabled={connecting}
            data-testid={`project-connect-github-${project.id}`}
            className={buttonClass}
          >
            {connecting ? 'Connecting…' : 'Connect GitHub'}
          </button>
        )}
      </div>
      {status && (
        <p className="text-xs text-gray-400" role="status">
          {status}
        </p>
      )}
    </div>
  );
}
