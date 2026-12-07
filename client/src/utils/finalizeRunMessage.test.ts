import { describe, it, expect } from 'vitest';
import { findFinalizeRunMessageId } from './finalizeRunMessage';

describe('findFinalizeRunMessageId', () => {
  it('finds the last message the run wrote', () => {
    const meta = (kind: string, runId: string) => JSON.stringify({ kind, runId });
    const messages = [
      { id: 'm1', metadata: meta('finalize_run_started', 'run-1') },
      { id: 'm2', metadata: meta('finalize_run_terminal', 'run-1') },
      { id: 'm3', metadata: meta('finalize_run_started', 'run-2') },
      { id: 'm4', metadata: null },
    ];
    expect(findFinalizeRunMessageId(messages, 'run-1')).toBe('m2');
    expect(findFinalizeRunMessageId(messages, 'run-2')).toBe('m3');
    expect(findFinalizeRunMessageId(messages, 'run-9')).toBeNull();
  });
});
