import { useState, type FormEvent } from 'react';
import { productionDomainSourceFrom, useProductionDomain } from '@shared/hooks/useProductionDomain';
import {
  DOMAIN_COPY,
  DOMAIN_STATE_VIEW,
  PRODUCTION_DOMAIN_POLL_MS,
  domainHasEnded,
  domainNote,
  domainRequestNote,
  removeDomainConfirm,
  type DnsRecordWire,
  type DomainNameWire,
  type ProductionDomainWire,
} from '@shared/utils/productionDomain';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = productionDomainSourceFrom(api);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const TONE = {
  ok: 'bg-emerald-900/60 text-emerald-300',
  busy: 'bg-amber-900/60 text-amber-300',
  error: 'bg-red-900/60 text-red-300',
};

function Records({ records }: { records: DnsRecordWire[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="text-left text-xs">
        <tbody>
          {records.map((r) => (
            <tr key={`${r.type} ${r.value}`} className="align-top">
              <td className="pr-3 font-semibold text-gray-300">{r.type}</td>
              <td className="pr-3 font-mono text-gray-300">{r.name}</td>
              <td className="break-all font-mono text-gray-100">{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const Found = ({ ok }: { ok: boolean }) => (
  <span className={`text-xs ${ok ? 'text-emerald-400' : 'text-amber-400'}`}>
    {ok ? DOMAIN_COPY.recordOk : DOMAIN_COPY.recordMissing}
  </span>
);

function Name({ name, domain }: { name: DomainNameWire; domain: string }) {
  return (
    <div className="space-y-1" data-testid={`domain-name-${name.hostname}`}>
      <p className="text-xs text-gray-400">
        <span className="text-gray-200">{name.hostname}</span> <Found ok={name.ok} />
        {name.redirects && ` ${DOMAIN_COPY.optional} ${domain}.`}
      </p>
      <Records records={name.records} />
      {name.alternative && (
        <>
          <p className="text-xs text-gray-500">{DOMAIN_COPY.alternative}</p>
          <Records records={[name.alternative]} />
        </>
      )}
      {name.detail && <p className="break-words text-xs text-amber-400">{name.detail}</p>}
    </div>
  );
}

function Domain({
  domain: d,
  locked,
  onSet,
  onRemove,
  onCheck,
}: {
  domain: ProductionDomainWire;
  locked: boolean;
  onSet: () => void;
  onRemove: () => void;
  onCheck: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const ended = domainHasEnded(d.state);
  const view = DOMAIN_STATE_VIEW[d.state];
  const confirm = removeDomainConfirm(d.hostname);
  const note = domainNote(d);
  return (
    <li className="space-y-2 py-3" data-testid={`domain-item-${d.hostname}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-gray-200">{d.hostname}</span>
        <span
          className={`rounded px-1.5 py-0.5 text-xs ${TONE[view.tone]}`}
          data-testid={`domain-state-${d.hostname}`}
        >
          {view.label}
        </span>
      </div>
      {note && <p className="break-words text-xs text-gray-400">{note}</p>}
      {!ended && (
        <>
          <p className="text-xs text-gray-400">
            {d.state === 'live' ? DOMAIN_COPY.recordsLive : DOMAIN_COPY.records}
          </p>
          {d.names.map((n) => (
            <Name key={n.hostname} name={n} domain={d.hostname} />
          ))}
          {d.otherRecords.length > 0 && (
            <div className="space-y-1" data-testid={`domain-records-${d.hostname}`}>
              <p className="text-xs text-gray-400">{DOMAIN_COPY.otherRecords}</p>
              {d.otherRecords.map((r) => (
                <div key={`${r.type} ${r.name} ${r.value}`}>
                  <p className="text-xs text-gray-400">
                    {r.purpose} <Found ok={r.ok} />
                  </p>
                  <Records records={[r]} />
                  {r.detail && <p className="text-xs text-amber-400">{r.detail}</p>}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {confirming ? (
        <div role="alertdialog" aria-label={confirm.title} className="space-y-2">
          <p className="text-sm text-gray-100">{confirm.title}</p>
          <p className="text-xs text-gray-400">{confirm.message}</p>
          <div className="flex gap-2">
            <button
              type="button"
              className={`${BUTTON} bg-red-600 hover:bg-red-500`}
              disabled={locked}
              onClick={onRemove}
            >
              {confirm.action}
            </button>
            <button
              type="button"
              className={`${BUTTON} bg-gray-700 hover:bg-gray-600`}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`${BUTTON} bg-gray-700 hover:bg-gray-600`}
            disabled={locked}
            onClick={ended ? onSet : onCheck}
            data-testid={`domain-check-${d.hostname}`}
          >
            {ended ? DOMAIN_COPY.retry : DOMAIN_COPY.check}
          </button>
          <button
            type="button"
            className={`${BUTTON} bg-gray-700 hover:bg-gray-600`}
            disabled={locked}
            onClick={() => setConfirming(true)}
            data-testid={`domain-remove-${d.hostname}`}
          >
            {DOMAIN_COPY.remove}
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * Where people reach the production app, and its custom domain. Renders nothing for a
 * project created without the self-running option.
 */
export default function ProductionDomainSection({
  project,
  revision,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const s = useProductionDomain(source, project, revision);
  const [typed, setTyped] = useState('');
  useVisibleIntervalRefresh(s.reload, PRODUCTION_DOMAIN_POLL_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { data } = s;
  if (!data) {
    return s.failed ? (
      <p className="text-xs text-red-400" role="alert">
        {DOMAIN_COPY.loadFailed}{' '}
        <button type="button" className="underline" onClick={() => void s.reload()}>
          {DOMAIN_COPY.retry}
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">{DOMAIN_COPY.loading}</p>
    );
  }
  const note = domainRequestNote(data.request);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await s.set(typed.trim())) setTyped('');
  };
  return (
    <div className="space-y-4" data-testid="production-domain">
      {data.problem && (
        <p className="text-xs text-amber-400" data-testid="domain-problem">
          {data.problem}
        </p>
      )}
      {data.address && (
        <div className="space-y-1 text-xs text-gray-400" data-testid="domain-address">
          <p>
            {DOMAIN_COPY.builtIn}:{' '}
            <a
              href={data.address.url}
              target="_blank"
              rel="noreferrer"
              className="text-sky-300 underline"
            >
              {data.address.url}
            </a>
          </p>
          {data.address.redirectsTo && (
            <p>
              {DOMAIN_COPY.redirects} {data.address.redirectsTo}
            </p>
          )}
        </div>
      )}
      {note && (
        <p className="text-xs text-amber-400" data-testid="domain-request">
          {note}
        </p>
      )}
      {data.address && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-gray-200">{DOMAIN_COPY.custom}</h3>
          <p className="text-xs text-gray-500">{DOMAIN_COPY.customHint}</p>
          {!data.canChange && (
            <p className="text-xs text-amber-400" data-testid="domain-read-only">
              {DOMAIN_COPY.readOnly}
            </p>
          )}
          <ul className="divide-y divide-gray-800">
            {data.domains.map((d) => (
              <Domain
                key={d.hostname}
                domain={d}
                locked={s.locked}
                onSet={() => void s.set(d.hostname)}
                onRemove={() => void s.remove(d.hostname)}
                onCheck={() => void s.check()}
              />
            ))}
          </ul>
          <form className="flex flex-wrap gap-2" onSubmit={(e) => void submit(e)}>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              disabled={s.locked}
              placeholder={DOMAIN_COPY.placeholder}
              aria-label={DOMAIN_COPY.input}
              autoCapitalize="none"
              spellCheck={false}
              data-testid="domain-input"
              className="min-w-0 flex-1 basis-56 rounded-lg border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-100"
            />
            <button
              type="submit"
              className={`${BUTTON} bg-blue-600 hover:bg-blue-500`}
              disabled={s.locked || !typed.trim()}
              data-testid="domain-save"
            >
              {data.domains.length ? DOMAIN_COPY.change : DOMAIN_COPY.add}
            </button>
          </form>
          {s.problem && (
            <p className="text-xs text-red-400" role="alert" data-testid="domain-failed">
              {DOMAIN_COPY.failed} {s.problem}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
