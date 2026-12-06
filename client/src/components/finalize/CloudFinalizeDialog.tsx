import { workbenchOverlay } from '../codeview/workbenchOverlay';
import { useCallback, useEffect, useState } from 'react';
import { CloudUpload, Loader2, X } from 'lucide-react';
import {
  api,
  type CloudFinalizeAutomation,
  type CloudFinalizeStateWire,
  type CloudHandoffWire,
} from '../../utils/api';
import {
  CLOUD_FINALIZE_AUTOMATION_OPTIONS,
  DEFAULT_CLOUD_FINALIZE_AUTOMATION,
} from '../../utils/cloudFinalize';
import { OPEN_VIEW_EVENT } from '../ProjectRemoteLinkSection';

/**
 * Finalize for a local session in a project linked to a remote Hub: pick the
 * automation level, commit and branch when needed, then push and hand the
 * work to a cloud session that runs Finalize.
 */
export default function CloudFinalizeDialog({
  sessionId,
  onClose,
  onHandedOff,
  onAttempted,
}: {
  sessionId: string;
  onClose: () => void;
  onHandedOff: (handoff: CloudHandoffWire) => void;
  /**
   * After every Finalize attempt, failed ones included: a push may have
   * landed and left the session locked on a pending handoff.
   */
  onAttempted?: () => void;
}) {
  const [state, setState] = useState<CloudFinalizeStateWire | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [automation, setAutomation] = useState<CloudFinalizeAutomation>(
    DEFAULT_CLOUD_FINALIZE_AUTOMATION,
  );
  const [branchName, setBranchName] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await api.getCloudFinalize(sessionId);
      setState(next);
      setBranchName((prev) => prev || next.suggestedBranch);
      setCommitMessage((prev) => prev || next.suggestedCommitMessage || '');
    } catch (err: any) {
      setLoadError(err?.message || 'Could not read the folder.');
    }
  }, [sessionId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose, submitting]);

  const hubBlocked = !!state && state.hub.state !== 'ok';
  const handedOff = state?.handoff?.status === 'handed_off';
  // A pushed but unconfirmed handoff resumes with the recorded branch and
  // commit; the folder's current state does not matter for it.
  const resuming = state?.handoff?.status === 'pushed';
  const needsBranch = !!state?.needsBranch && !resuming;
  const needsCommit = !!state?.dirty && !resuming;
  const canSubmit =
    !!state &&
    state.available &&
    state.isRepo &&
    !hubBlocked &&
    !submitting &&
    (!needsBranch || !!branchName.trim()) &&
    (!needsCommit || !!commitMessage.trim());

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!state) return;
    if (handedOff && state.handoff) {
      onHandedOff(state.handoff);
      onClose();
      return;
    }
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await api.startCloudFinalize(sessionId, {
        automation,
        ...(needsCommit ? { commitMessage: commitMessage.trim() } : {}),
        ...(needsBranch ? { branchName: branchName.trim() } : {}),
      });
      onHandedOff(result.handoff);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Finalize failed.');
      // The folder or the Hub changed under the dialog; show what holds now.
      if (
        err?.code === 'uncommitted_changes' ||
        err?.code === 'branch_required' ||
        err?.code === 'signed_out'
      ) {
        await load();
      }
    } finally {
      setSubmitting(false);
      onAttempted?.();
    }
  };

  const openRemoteHubs = () => {
    window.dispatchEvent(
      new CustomEvent(OPEN_VIEW_EVENT, { detail: { view: 'settings:remote-hubs' } }),
    );
    onClose();
  };

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[10vh]"
      onClick={() => (submitting ? null : onClose())}
      data-testid="cloud-finalize-backdrop"
    >
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-gray-700 bg-gray-900 shadow-2xl"
        data-testid="cloud-finalize-dialog"
      >
        <div className="flex items-center justify-between border-b border-gray-800 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <CloudUpload size={16} className="shrink-0 text-gray-400" />
            <h3 className="text-sm font-semibold text-gray-100">Finalize in the cloud</h3>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            disabled={submitting}
            className="text-gray-400 hover:text-gray-200"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3 text-sm text-gray-200">
          {!state && !loadError ? (
            <div className="flex items-center gap-2 text-gray-400">
              <Loader2 size={14} className="animate-spin" /> Checking the folder and the remote
              Hub...
            </div>
          ) : null}
          {loadError ? <p className="text-red-300">{loadError}</p> : null}

          {state && !state.available ? (
            <p className="text-gray-300">
              This session is not in a local project linked to a remote Hub.
            </p>
          ) : null}

          {state?.available && state.target ? (
            <>
              <p data-testid="cloud-finalize-target" className="text-gray-300">
                {state.target.githubRepo ? (
                  <>
                    Pushes your branch to{' '}
                    <span className="font-medium text-gray-100">
                      GitHub ({state.target.githubRepo})
                    </span>{' '}
                    with your own git credentials, then hands this session to a cloud session
                    on{' '}
                  </>
                ) : (
                  <>Pushes your branch and hands this session to a cloud session on </>
                )}
                <span className="font-medium text-gray-100">
                  {state.target.projectName} on {state.target.host}
                </span>
                , which runs Finalize there.
              </p>

              {hubBlocked ? (
                <div
                  data-testid="cloud-finalize-hub-blocked"
                  className="rounded-md border border-amber-700/50 bg-amber-900/20 px-3 py-2 text-amber-200"
                >
                  <p>{state.hub.message || 'The remote Hub is not available.'}</p>
                  <button
                    type="button"
                    onClick={openRemoteHubs}
                    className="mt-1 text-blue-300 hover:underline"
                  >
                    Open Remote Hubs settings
                  </button>
                </div>
              ) : null}

              {!state.isRepo ? (
                <p className="text-red-300">This folder is not a git repository.</p>
              ) : null}

              {handedOff ? (
                <p className="text-gray-300">
                  This session was already handed off on branch {state.handoff?.branch}.
                </p>
              ) : (
                <>
                  {resuming && state.handoff ? (
                    <p className="text-xs text-gray-400" data-testid="cloud-finalize-resume">
                      An earlier attempt pushed {state.handoff.branch} at{' '}
                      {state.handoff.pushedSha.slice(0, 10)} but the handoff was not confirmed.
                      Finalizing again hands off that commit.
                    </p>
                  ) : null}

                  {resuming ? null : (
                    <fieldset>
                      <legend className="mb-1 text-xs font-medium text-gray-400">
                        Automation in the cloud
                      </legend>
                      <div role="radiogroup" className="space-y-1">
                        {CLOUD_FINALIZE_AUTOMATION_OPTIONS.map((o) => (
                          <label
                            key={o.value}
                            className={`flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 ${
                              automation === o.value
                                ? 'border-blue-500/60 bg-blue-500/10'
                                : 'border-gray-800 hover:bg-gray-800/50'
                            }`}
                          >
                            <input
                              type="radio"
                              name="cloud-finalize-automation"
                              value={o.value}
                              checked={automation === o.value}
                              onChange={() => setAutomation(o.value)}
                              className="mt-0.5"
                            />
                            <span>
                              <span className="block text-gray-100">{o.label}</span>
                              <span className="block text-xs text-gray-400">{o.description}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  )}

                  {resuming ? null : needsBranch ? (
                    <label className="block" data-testid="cloud-finalize-branch">
                      <span className="mb-1 block text-xs font-medium text-gray-400">
                        {state.branch && state.branchHandedOff
                          ? `${state.branch} was already handed off to the cloud. Name a new branch for this work.`
                          : state.branch
                            ? `You are on ${state.branch}, the default branch. Name a new branch for this work.`
                            : 'HEAD is detached. Name a branch for this work.'}
                      </span>
                      <input
                        type="text"
                        value={branchName}
                        onChange={(e) => setBranchName(e.target.value)}
                        className="w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 font-mono text-xs text-gray-100"
                        aria-label="New branch name"
                      />
                    </label>
                  ) : state.branch ? (
                    <p className="text-xs text-gray-400">
                      Branch <span className="font-mono text-gray-300">{state.branch}</span>
                    </p>
                  ) : null}

                  {needsCommit ? (
                    <label className="block" data-testid="cloud-finalize-commit">
                      <span className="mb-1 block text-xs font-medium text-gray-400">
                        {state.changedFiles.length === 1
                          ? '1 uncommitted change. It will be committed with this message.'
                          : `${state.changedFiles.length} uncommitted changes. They will be committed with this message.`}
                      </span>
                      <textarea
                        value={commitMessage}
                        onChange={(e) => setCommitMessage(e.target.value)}
                        rows={4}
                        className="w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 font-mono text-xs text-gray-100"
                        aria-label="Commit message"
                      />
                    </label>
                  ) : null}
                </>
              )}
            </>
          ) : null}

          {error ? (
            <p
              data-testid="cloud-finalize-error"
              className="whitespace-pre-wrap break-words rounded-md border border-red-800/60 bg-red-950/40 px-3 py-2 font-mono text-xs text-red-200"
            >
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 border-t border-gray-800 px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-md px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800"
          >
            Cancel
          </button>
          {state?.available ? (
            <button
              type="submit"
              disabled={!handedOff && !canSubmit}
              data-testid="cloud-finalize-submit"
              className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : null}
              {handedOff
                ? 'Show handoff'
                : needsCommit
                  ? 'Commit all and finalize'
                  : 'Finalize in the cloud'}
            </button>
          ) : null}
        </div>
      </form>
    </div>
  );
}
