import { AlertCircle, Rocket } from 'lucide-react';
import {
  useProductionDeploys,
  type ProductionDeploysSource,
} from '@shared/hooks/useProductionDeploys';
import type { DeployHealthTone } from '@shared/utils/deployHealth';
import { DEPLOY_LATEST_LABEL, PRODUCTION_DEPLOYS_TITLE } from '@shared/utils/productionDeploy';
import { api } from '../utils/api';
import { parseDate } from '../utils/time';

const TONE_CLASS: Record<DeployHealthTone, string> = {
  ok: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  busy: 'border-blue-500/30 bg-blue-500/10 text-blue-200',
  bad: 'border-red-500/30 bg-red-500/10 text-red-300',
  undone: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
  off: 'border-gray-700 bg-gray-800/70 text-gray-300',
};
const BUTTON =
  'inline-flex min-h-[30px] items-center gap-1.5 rounded-md border px-2.5 text-xs disabled:cursor-not-allowed disabled:opacity-50';

const source: ProductionDeploysSource = {
  listDeployments: (projectId, query) => api.listDeployments(projectId, query),
  getDeployment: (projectId, id) => api.getDeployment(projectId, id),
  triggerDeployment: (projectId, env, body) => api.triggerDeployment(projectId, env, body),
  approveDeployment: (projectId, id) => api.approveDeployment(projectId, id),
};
const visible = () => !document.hidden;

/** The deploys of a production app, newest first. `canDeploy`: there is an app to replace. */
export default function ProductionDeployList({
  projectId,
  canManage,
  canDeploy,
}: {
  projectId: string;
  canManage: boolean;
  canDeploy: boolean;
}) {
  const d = useProductionDeploys(source, projectId, visible);
  const deployButton = canManage && canDeploy;
  if (!d.rows.length && !deployButton && !d.problem) return null;
  return (
    <div className="mt-4 border-t border-gray-800 pt-3" data-testid="production-deploys">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-gray-100">{PRODUCTION_DEPLOYS_TITLE}</h3>
        {deployButton && (
          <button
            type="button"
            disabled={d.busy || d.underWay}
            onClick={() => void d.deployLatest()}
            className={`${BUTTON} ml-auto border-sky-500/40 bg-sky-500/15 text-sky-100 hover:bg-sky-500/25`}
          >
            <Rocket size={13} /> {DEPLOY_LATEST_LABEL}
          </button>
        )}
      </div>
      {d.problem && (
        <p role="alert" className="mt-2 flex items-start gap-1.5 text-sm text-red-400">
          <AlertCircle size={14} className="mt-0.5 shrink-0" /> {d.problem}
        </p>
      )}
      <ul className="mt-2 divide-y divide-gray-800">
        {d.rows.map((row) => (
          <li key={row.id} className="py-2" data-testid="production-deploy">
            <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${TONE_CLASS[row.outcome.tone]}`}
              >
                {row.outcome.label}
              </span>
              {row.switchedBack && <span className="text-amber-200">switched back</span>}
              <span className="text-sm text-gray-200">{row.range}</span>
              {row.duration && <span>{row.duration}</span>}
              {row.startedAt && <span>{parseDate(row.startedAt)?.toLocaleString()}</span>}
              <span className="ml-auto flex gap-2">
                {canManage && row.waits && (
                  <button
                    type="button"
                    disabled={d.busy}
                    onClick={() => void d.approve(row.id)}
                    className={`${BUTTON} border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-100 hover:bg-fuchsia-500/25`}
                  >
                    Approve
                  </button>
                )}
                <button
                  type="button"
                  aria-expanded={row.steps !== null}
                  onClick={() => void d.toggleSteps(row.id)}
                  className={`${BUTTON} border-gray-700 text-gray-300 hover:bg-gray-800`}
                >
                  {row.steps ? 'Hide steps' : 'Show steps'}
                </button>
              </span>
            </div>
            {row.error && <p className="mt-1 break-words text-xs text-red-300">{row.error}</p>}
            {row.notes.map((note) => (
              <p key={note} className="mt-1 text-xs text-amber-300">
                {note}
              </p>
            ))}
            {row.steps && (
              <ol className="mt-2 space-y-1 text-xs text-gray-300">
                {row.steps.map((step) => (
                  <li key={step.id}>
                    {step.name}: {step.status}
                    {step.error && step.error !== row.error && (
                      <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-gray-800 bg-gray-950 p-2 text-gray-400">
                        {step.error}
                      </pre>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
