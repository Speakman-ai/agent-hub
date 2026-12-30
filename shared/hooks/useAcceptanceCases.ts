import { useCallback, useEffect, useRef, useState } from 'react';
import {
  acceptanceCasesPath,
  type AcceptanceCaseEdit,
  type AcceptanceCaseSource,
  type ReviewedCaseList,
} from '../utils/acceptanceCaseReview.js';

export interface AcceptanceCasesApi {
  getAcceptanceCases: (source: AcceptanceCaseSource) => Promise<ReviewedCaseList>;
  putAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { cases: AcceptanceCaseEdit[]; expectedRevision: number },
  ) => Promise<ReviewedCaseList>;
  approveAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { expectedRevision: number },
  ) => Promise<ReviewedCaseList>;
  markAcceptanceCasesNotNeeded: (
    source: AcceptanceCaseSource,
    body: { reason?: string; expectedRevision: number },
  ) => Promise<ReviewedCaseList>;
  draftAcceptanceCases: (
    source: AcceptanceCaseSource,
    body: { replaceApproved?: boolean; expectedRevision: number },
  ) => Promise<ReviewedCaseList>;
}

/**
 * Calls `changed` when the list of `source` may have changed: on an event about
 * it, and when events may have been missed. Must keep its identity between renders.
 */
export type AcceptanceCasesSubscribe = (
  source: AcceptanceCaseSource,
  changed: () => void,
) => () => void;

type ApiError = Error & { status?: number; code?: string };

/** The mobile API client puts the HTTP status in front of the server's message. */
const messageOf = (err: ApiError | undefined, fallback: string) =>
  err?.message?.replace(/^\d{3}: /, '') || fallback;

/** What a change came to: `conflict` when the list was not the one the person saw. */
export type CaseChangeResult = 'done' | 'conflict' | 'failed';

/**
 * One list of acceptance cases, kept current from the board and session events,
 * and the changes a person can make to it.
 */
export function useAcceptanceCases(
  source: AcceptanceCaseSource,
  { api, subscribe }: { api: AcceptanceCasesApi; subscribe: AcceptanceCasesSubscribe },
) {
  const path = acceptanceCasesPath(source);
  const [list, setList] = useState<ReviewedCaseList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRedraft, setConfirmRedraft] = useState(false);
  const [draftUnavailable, setDraftUnavailable] = useState(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const reads = useRef(0);
  const shown = useRef<ReviewedCaseList | null>(null);
  const changing = useRef(false);

  // Answers can arrive out of order; an older revision of the same list never wins.
  const apply = useCallback((next: ReviewedCaseList) => {
    const prev = shown.current;
    if (!prev || prev.planId !== next.planId || next.revision >= prev.revision) {
      shown.current = next;
      setList(next);
    }
    setLoadError(null);
  }, []);

  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const next = await api.getAcceptanceCases(sourceRef.current);
      if (mine === reads.current) apply(next);
    } catch (err: unknown) {
      if (mine === reads.current) {
        setLoadError(messageOf(err as ApiError, 'The acceptance cases could not be loaded.'));
      }
    }
  }, [api, apply]);

  useEffect(() => {
    void load();
  }, [load, path]);

  // `path` stands for `source`, which may be a new object on every render.
  useEffect(() => subscribe(sourceRef.current, () => void load()), [subscribe, path, load]);

  const change = useCallback(
    async (
      send: () => Promise<ReviewedCaseList>,
      onError?: (err: ApiError) => boolean,
    ): Promise<CaseChangeResult> => {
      if (changing.current) return 'failed';
      changing.current = true;
      setBusy(true);
      setNotice(null);
      setConfirmRedraft(false);
      try {
        apply(await send());
        return 'done';
      } catch (caught: unknown) {
        const err = caught as ApiError;
        if (onError?.(err)) return 'failed';
        // The list is not what the screen shows, so show it as it is now.
        if (err.status === 409 || err.code === 'unknown_case') await load();
        if (err.code === 'revision_conflict' || err.code === 'unknown_case') {
          setNotice('Someone changed this list, so nothing was saved. This is the latest version.');
          return 'conflict';
        }
        setNotice(messageOf(err, 'That did not work. Try again.'));
        return 'failed';
      } finally {
        changing.current = false;
        setBusy(false);
      }
    },
    [apply, load],
  );

  const revision = list?.revision ?? 0;

  return {
    list,
    loadError,
    notice,
    busy,
    confirmRedraft,
    draftUnavailable,
    reload: load,
    /** Of the newest list, also right after a change, before it is rendered. */
    latestRevision: () => shown.current?.revision ?? 0,
    cancelRedraft: () => setConfirmRedraft(false),
    /** `seenRevision`: the list the edit was started on, when that is not the one shown. */
    save: (cases: AcceptanceCaseEdit[], seenRevision = revision) =>
      change(() => api.putAcceptanceCases(source, { cases, expectedRevision: seenRevision })),
    approve: () => change(() => api.approveAcceptanceCases(source, { expectedRevision: revision })),
    markNotNeeded: (reason: string) =>
      change(() =>
        api.markAcceptanceCasesNotNeeded(source, {
          ...(reason.trim() ? { reason: reason.trim() } : {}),
          expectedRevision: revision,
        }),
      ),
    draft: (replaceApproved = false) =>
      change(
        () =>
          api.draftAcceptanceCases(source, {
            ...(replaceApproved ? { replaceApproved: true } : {}),
            expectedRevision: revision,
          }),
        (err) => {
          if (err.status === 404) setDraftUnavailable(true);
          else if (err.code === 'approved_needs_confirmation') setConfirmRedraft(true);
          else return false;
          return true;
        },
      ),
  };
}
