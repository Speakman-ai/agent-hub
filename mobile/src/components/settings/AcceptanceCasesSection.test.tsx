import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Switch: 'Switch',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
const { default: AcceptanceCasesSection } = await import('./AcceptanceCasesSection');

describe('AcceptanceCasesSection', () => {
  it('saves both settings and shows a refusal', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    let tree!: ReturnType<typeof TestRenderer.create>;
    act(() => {
      tree = TestRenderer.create(<AcceptanceCasesSection project={{}} onSave={onSave} />);
    });
    const toggle = () => tree.root.findByType('Switch' as never);
    const option = (label: string) => tree.root.findByProps({ accessibilityLabel: label });
    expect(toggle().props.value).toBe(false);
    expect(option('Approve myself').props.accessibilityState).toEqual({ selected: true });

    await act(async () => toggle().props.onValueChange(true));
    expect(onSave).toHaveBeenLastCalledWith({ acceptanceCases: 'on' });
    onSave.mockRejectedValueOnce(new Error('Only a person can'));
    await act(async () => option('Auto approve').props.onPress());
    expect(onSave).toHaveBeenLastCalledWith({ acceptanceCasesApproval: 'auto' });
    expect(tree.root.findByProps({ accessibilityRole: 'alert' }).props.children).toBe(
      'Only a person can',
    );
  });
});
