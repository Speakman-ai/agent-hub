import { useCallback, useState } from 'react';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';
import {
  OUTREACH_SENDABLE,
  type OutreachCounts,
  type OutreachDraftWire,
  type OutreachForm,
  type OutreachSendable,
  type OutreachWire,
} from '../utils/outreach.js';
import {
  SENT_DAY_PROBLEM,
  SENT_URL_PROBLEM,
  approvable,
  draftActions,
  localDay,
  sentMoment,
  settingsForm,
  settingsPatch,
  webLink,
  type ApproveAllOutcome,
  type OutreachSettingsForm,
  type OutreachSettingsPatch,
} from '../utils/outreachView.js';

type Id = [projectId: string, draftId: string];
/** The calls both clients' `api` objects have. */
export interface OutreachApi {
  getOutreach: (projectId: string) => Promise<OutreachWire>;
  getOutreachCounts: (projectId: string) => Promise<OutreachCounts>;
  editOutreachDraft: (
    ...args: [
      ...Id,
      edit: { revision: number; subject?: string; text?: string; form?: OutreachForm },
    ]
  ) => Promise<unknown>;
  approveOutreachDraft: (
    ...args: [...Id, body: { revision: number; fingerprint: string }]
  ) => Promise<unknown>;
  declineOutreachDraft: (
    ...args: [...Id, body: { reason?: string; neverContact?: boolean }]
  ) => Promise<unknown>;
  markOutreachDraftSent: (
    ...args: [...Id, body: { sentAt: string; url?: string }]
  ) => Promise<unknown>;
  saveOutreachSettings: (projectId: string, patch: OutreachSettingsPatch) => Promise<OutreachWire>;
}

/** The version of a draft that is on screen, sender and account included. */
const asRead = ({ revision, fingerprint }: OutreachDraftWire) => ({ revision, fingerprint });

/** What is typed for one draft and not sent to the server yet. */
export type DraftForm =
  | { type: 'edit'; revision: number; subject: string; text: string; values: string[] }
  | { type: 'decline'; reason: string; neverContact: boolean }
  | { type: 'sent'; day: string; url: string };

/** Only what was typed, so that a change made elsewhere meanwhile is not put back. */
type TypedSettings = Partial<Omit<OutreachSettingsForm, 'kinds'>> & {
  kinds: Partial<Record<OutreachSendable, Partial<{ on: boolean; limit: string }>>>;
};
const NOTHING_TYPED: TypedSettings = { kinds: {} };
const withTyped = (stored: OutreachSettingsForm, typed: TypedSettings): OutreachSettingsForm => ({
  ...{ ...stored, ...typed },
  kinds: {
    message: { ...stored.kinds.message, ...typed.kinds.message },
    announcement: { ...stored.kinds.announcement, ...typed.kinds.announcement },
    directory: { ...stored.kinds.directory, ...typed.kinds.directory },
  },
});

/** What `problem` is about when it is no draft. */
const SETTINGS = 'settings';

/**
 * The drafts of a self-running project and what a person does with them, the same on web and
 * mobile. Asks for nothing on any other project. Mount it once per project (`key`): what is
 * typed belongs to the project it was typed in. `api` must keep its identity.
 */
export function useOutreach(
  api: OutreachApi,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const { projectId, data, failed, reload } = useLoaded(api.getOutreach, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  const [about, setAbout] = useState<string | null>(null);
  const [wrong, setWrong] = useState<{ id: string; text: string } | null>(null);
  const [forms, setForms] = useState<Record<string, DraftForm>>({});
  const [asked, setAsked] = useState<OutreachDraftWire[] | null>(null);
  const [outcome, setOutcome] = useState<ApproveAllOutcome | null>(null);
  const [typed, setTyped] = useState<TypedSettings>(NOTHING_TYPED);
  const [notYet, setNotYet] = useState<OutreachSendable[]>([]);

  const setForm = (id: string, form: DraftForm | null) => {
    setWrong(null);
    setAbout(null);
    setForms(({ [id]: _closed, ...rest }) => (form ? { ...rest, [id]: form } : rest));
  };
  const act = async (id: string, work: () => Promise<unknown>): Promise<boolean> => {
    setAbout(id);
    setWrong(null);
    const done = await save(work);
    if (done) setForm(id, null);
    return done;
  };

  const stored = data && settingsForm(data);
  const form = stored && withTyped(stored, typed);
  const change = stored && form ? settingsPatch(stored, form) : null;
  const patch = change && 'patch' in change ? change.patch : null;
  const editing = Object.values(forms).some((f) => f.type === 'edit');

  return {
    data,
    failed,
    reload,
    busy,
    /** Why the last thing a person did with this draft was not done. */
    problemOf: (id: string): string | null =>
      wrong?.id === id ? wrong.text : about === id ? problem : null,

    formOf: (id: string): DraftForm | null => forms[id] ?? null,
    setForm,
    startEdit: (d: OutreachDraftWire) =>
      setForm(d.id, {
        ...{ type: 'edit', revision: d.revision, subject: d.subject, text: d.text },
        values: d.form?.fields.map((f) => f.value) ?? [],
      }),
    startDecline: (d: OutreachDraftWire) =>
      setForm(d.id, { type: 'decline', reason: '', neverContact: false }),
    startSent: (d: OutreachDraftWire) => setForm(d.id, { type: 'sent', day: localDay(), url: '' }),
    /** Sends what the open form of the draft holds. */
    submit: async (d: OutreachDraftWire): Promise<void> => {
      const f = forms[d.id];
      if (!f) return;
      if (f.type === 'edit') {
        const { revision: read, subject, text, values } = f;
        await act(d.id, () =>
          api.editOutreachDraft(projectId!, d.id, {
            revision: read,
            ...(d.form
              ? {
                  form: {
                    ...d.form,
                    fields: d.form.fields.map((field, i) => ({
                      ...field,
                      value: values[i] ?? field.value,
                    })),
                  },
                }
              : { text, ...(d.kind !== 'community_post' && { subject }) }),
          }),
        );
      } else if (f.type === 'decline') {
        const reason = f.reason.trim();
        await act(d.id, () =>
          api.declineOutreachDraft(projectId!, d.id, {
            ...(reason && { reason }),
            ...(f.neverContact && { neverContact: true }),
          }),
        );
      } else {
        const sentAt = sentMoment(f.day);
        const url = f.url.trim();
        if (!sentAt) return setWrong({ id: d.id, text: SENT_DAY_PROBLEM });
        if (url && !webLink(url)) return setWrong({ id: d.id, text: SENT_URL_PROBLEM });
        await act(d.id, () =>
          api.markOutreachDraftSent(projectId!, d.id, { sentAt, ...(url && { url }) }),
        );
      }
    },
    approve: (d: OutreachDraftWire) =>
      act(d.id, () => api.approveOutreachDraft(projectId!, d.id, asRead(d))),

    /** Drafts "Approve all" would approve now. */
    approvable: data ? approvable(data.drafts) : [],
    /** Something typed is not saved, so what is on screen is not what would be sent. */
    editing,
    /** The drafts a person is asked about, as they were on screen. Null: not asked. */
    asked,
    startApproveAll: () => {
      setOutcome(null);
      setAsked(data && !editing ? approvable(data.drafts) : null);
    },
    cancelApproveAll: () => setAsked(null),
    outcome,
    /**
     * One by one, each as it was read: the server refuses one whose text or sender is another
     * by the time its turn comes. What was written later is not touched.
     */
    approveAll: async (): Promise<void> => {
      const read = asked;
      if (!read) return;
      const result: ApproveAllOutcome = { approved: 0, asked: read.length, failed: [] };
      const fail = (d: OutreachDraftWire, why: string) =>
        void result.failed.push({ id: d.id, name: d.target.name, why });
      setAbout(null);
      await save(async () => {
        for (const d of read) {
          try {
            await api.approveOutreachDraft(projectId!, d.id, asRead(d));
            result.approved++;
          } catch (err) {
            fail(d, err instanceof Error ? err.message : String(err));
          }
        }
      });
      setAsked(null);
      setOutcome(result);
    },

    settings: form,
    setSettings: (next: Partial<Omit<OutreachSettingsForm, 'kinds'>>) =>
      setTyped((was) => ({ ...was, ...next })),
    setKind: (kind: OutreachSendable, next: Partial<{ on: boolean; limit: string }>) =>
      setTyped((was) => ({
        ...was,
        kinds: { ...was.kinds, [kind]: { ...was.kinds[kind], ...next } },
      })),
    settingsChanged: !!patch && Object.keys(patch).length > 0,
    settingsProblem:
      change && 'error' in change ? change.error : about === SETTINGS ? problem : null,
    /** Turned on here, and still off on the server: somebody has to allow it first. */
    waitsForApproval: (kind: OutreachSendable): boolean =>
      notYet.includes(kind) &&
      !data?.settings.kinds.find((k) => k.kind === kind)?.sendWithoutAsking,
    saveSettings: async (): Promise<void> => {
      if (!patch) return;
      let saved: OutreachWire | null = null;
      setAbout(SETTINGS);
      const done = await save(async () => {
        saved = await api.saveOutreachSettings(projectId!, patch);
      });
      if (!done) return;
      const kinds = (saved as OutreachWire | null)?.settings?.kinds ?? [];
      setNotYet(
        OUTREACH_SENDABLE.filter(
          (kind) =>
            patch.sendWithoutAsking?.[kind] &&
            kinds.some((k) => k.kind === kind && !k.sendWithoutAsking),
        ),
      );
      setTyped(NOTHING_TYPED);
    },
    actionsOf: draftActions,
  };
}
export type OutreachView = ReturnType<typeof useOutreach>;

const NO_COUNTS: OutreachCounts = { drafted: 0, toAnswer: 0, toCheck: 0, needsAttention: 0 };
/** How many drafts need the person, for the navigation. None for a project without outreach. */
export function useOutreachCounts(
  load: OutreachApi['getOutreachCounts'],
  project: ListedProject | null | undefined,
  revision: unknown,
): OutreachCounts {
  const read = useCallback((id: string) => load(id), [load]);
  return useLoaded(read, project, revision).data ?? NO_COUNTS;
}
