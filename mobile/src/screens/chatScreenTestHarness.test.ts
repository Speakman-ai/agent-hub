import { describe, expect, it, vi } from 'vitest';
import { componentStubs } from './chatScreenTestHarness';

describe('componentStubs', () => {
  it('stubs a panel no test has heard of', () => {
    const stubs = componentStubs(`
      import BrandNewPanel, { type PanelProps } from '../components/BrandNewPanel';
      import {
        NewDock as Dock,
        NewDockContext,
        openDock,
      } from '../components/NewDock';
      import type { Only } from '../components/TypesOnly';
      import { api } from '../utils/api';
    `);
    expect([...stubs.keys()]).toEqual(['../components/BrandNewPanel', '../components/NewDock']);
    const panel = stubs.get('../components/BrandNewPanel') as any;
    expect(Object.keys(panel)).toEqual(['default']);
    expect(panel.default()).toBeNull();
    const dock = stubs.get('../components/NewDock') as any;
    expect(dock.NewDock()).toBeNull();
    expect(dock.NewDockContext.Provider({ children: 'chat' })).toBe('chat');
    expect(vi.isMockFunction(dock.openDock)).toBe(true);
  });

  it('applies an override and keeps the other exports stubbed', () => {
    const Panel = () => 'seen';
    const stubs = componentStubs(`import Panel, { Extra } from '../components/Panel';`, {
      Panel: { default: Panel },
    });
    const panel = stubs.get('../components/Panel') as any;
    expect(panel.default).toBe(Panel);
    expect(panel.Extra()).toBeNull();
  });

  it('names an override for a component ChatScreen no longer imports', () => {
    expect(() => componentStubs('', { GonePanel: { default: () => null } })).toThrow(
      'ChatScreen does not import ../components/GonePanel',
    );
  });
});
