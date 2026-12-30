/**
 * What a review turn on a person's machine cost, on both ends of the relay.
 *
 * The machine keeps the figures of the parsed result events and sends them to
 * the Hub, which feeds them to its own spend recorder as the events they came
 * from. The machine records nothing itself, so a review stays one ledger row.
 */
import {
  MAX_REVIEW_SPEND_RESULTS,
  type ReviewSpend,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { SpendRecorder } from '../spend-ledger.js';

/** Fills `into` from the CLI's events. A result without any figure is left out. */
export function createReviewSpendCollector(into: ReviewSpend): SpendRecorder {
  return {
    onEvent(event) {
      if (event.type === 'system') {
        into.threadId = event.sessionId ?? into.threadId;
        return;
      }
      if (event.type !== 'result') return;
      const { costUsd, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens } = event;
      const counts = { inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens };
      const { spendTokens } = event;
      const figures = [costUsd, ...Object.values(counts), ...Object.values(spendTokens ?? {})];
      if (figures.every((v) => v == null)) return;
      into.results.push({ costUsd, ...counts, ...(spendTokens ? { spendTokens } : {}) });
      // Later results carry running totals, so the first ones can go.
      if (into.results.length > MAX_REVIEW_SPEND_RESULTS) into.results.shift();
    },
    finish() {},
  };
}

export function recordReviewSpend(recorder: SpendRecorder, spend: ReviewSpend): void {
  if (spend.threadId) {
    recorder.onEvent({
      type: 'system',
      sessionId: spend.threadId,
      model: null,
      cwd: null,
      tools: [],
    });
  }
  for (const figures of spend.results) {
    recorder.onEvent({
      type: 'result',
      text: '',
      durationMs: null,
      numTurns: null,
      isError: false,
      ...figures,
    });
  }
}
