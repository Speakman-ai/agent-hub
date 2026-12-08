import { describe, expect, it } from 'vitest';
import {
  cardMachineWait,
  epicRunTargetLabel,
  epicRunTargetWait,
  runTargetMachineOptionLabel,
} from './epicRunTarget.js';

describe('epic run target labels', () => {
  it('names the machine, or nothing for the cloud', () => {
    expect(epicRunTargetLabel({})).toBeNull();
    expect(
      epicRunTargetLabel({ run_target_machine_id: 'm1', run_target_machine_name: 'Ana Mac' }),
    ).toBe('Workers run on Ana Mac');
    expect(epicRunTargetLabel({ run_target_machine_id: 'm1' })).toBe('Workers run on m1');
    expect(
      epicRunTargetLabel({
        run_target_machine_id: null,
        run_target_machine_name: "another person's computer",
        run_target_other_person: true,
      }),
    ).toBe("Workers run on another person's computer");
    expect(epicRunTargetWait({ run_target_wait: ' Waiting for Ana Mac ' })).toBe(
      'Waiting for Ana Mac',
    );
  });

  it('hides a card wait once the card is settled', () => {
    expect(cardMachineWait({ machine_wait: 'Waiting for Ana Mac' }, 'To Do')).toBe(
      'Waiting for Ana Mac',
    );
    expect(cardMachineWait({ machine_wait: 'Work done on Ana Mac' }, 'Done')).toBeNull();
    expect(cardMachineWait({ machine_wait: null }, 'To Do')).toBeNull();
  });

  it('marks offline and unlinked machines in the picker', () => {
    const m = { machineId: 'm1', machineName: 'Ana Mac', online: true, linked: true };
    expect(runTargetMachineOptionLabel(m)).toBe('Ana Mac');
    expect(runTargetMachineOptionLabel({ ...m, online: false, linked: null })).toBe(
      'Ana Mac (offline)',
    );
    expect(runTargetMachineOptionLabel({ ...m, linked: false })).toBe(
      'Ana Mac (project not linked)',
    );
  });
});
