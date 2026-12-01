import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  Switch: 'Switch',
  StyleSheet: { create: (styles: unknown) => styles },
}));

const { default: ReflectorSection } = await import('./ReflectorSection');

async function render(project: unknown) {
  const saveField = vi.fn().mockResolvedValue(undefined);
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ReflectorSection project={project} saving={false} saveField={saveField} />,
    );
  });
  return { r, saveField };
}

describe('ReflectorSection (mobile)', () => {
  it('defaults off with no cap input, and turns on through saveField', async () => {
    const { r, saveField } = await render({ id: 'p1' });
    const toggle = r.root.find((n) => n.props.testID === 'project-reflector-p1');
    expect(toggle.props.value).toBe(false);
    expect(r.root.findAll((n) => n.props.testID === 'project-reflector-cap-p1')).toHaveLength(0);
    await act(async () => toggle.props.onValueChange(true));
    expect(saveField).toHaveBeenCalledWith({ reflector: { enabled: true } });
  });

  it('saves a valid cap and resets an invalid one', async () => {
    const { r, saveField } = await render({ id: 'p1', reflector: { enabled: true } });
    const cap = () => r.root.find((n) => n.props.testID === 'project-reflector-cap-p1');
    expect(cap().props.value).toBe('3');
    await act(async () => cap().props.onChangeText('99'));
    await act(async () => cap().props.onBlur());
    expect(cap().props.value).toBe('3');
    expect(saveField).not.toHaveBeenCalled();
    await act(async () => cap().props.onChangeText('5'));
    await act(async () => cap().props.onBlur());
    expect(saveField).toHaveBeenCalledWith({ reflector: { dailyCap: 5 } });
  });
});
