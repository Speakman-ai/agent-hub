import { parse } from 'jsonc-parser';
import { fonts } from '../shared/designTokens.js';
import { CODE_SERVER_VERSION } from './code-server-release.js';
import {
  DEFAULT_LAUNCH_FLAGS,
  DEFAULT_SETTINGS,
  DEFAULTS_VERIFIED_ON,
  ENFORCED_SETTINGS,
  codeServerDefaultArgv,
  enforcedWorkspaceSettings,
  enforcedImportReason,
  machineSettingsText,
  managedMachineSettings,
} from './code-server-defaults.js';

describe('code-server defaults', () => {
  it('were verified on the pinned code-server version', () => {
    // A version bump must re-check every flag and setting in
    // code-server-defaults.ts against the new release, then update
    // DEFAULTS_VERIFIED_ON.
    expect(DEFAULTS_VERIFIED_ON).toBe(CODE_SERVER_VERSION);
  });

  it('keeps an explicit experimental layout choice when applying the 35px layout default', () => {
    expect(managedMachineSettings(null).settings['workbench.experimental.modernUI']).toBe(false);
    expect(
      managedMachineSettings('{"workbench.experimental.modernUI": true}').settings,
    ).not.toHaveProperty('workbench.experimental.modernUI');
    expect(
      managedMachineSettings(null, '{"workbench.experimental.modernUI": true}').settings,
    ).toHaveProperty('workbench.experimental.modernUI', true);
  });

  it('give every entry a reason', () => {
    for (const entry of [...DEFAULT_LAUNCH_FLAGS, ...ENFORCED_SETTINGS, ...DEFAULT_SETTINGS]) {
      expect(entry.hides.length).toBeGreaterThan(0);
      expect(entry.why.length).toBeGreaterThan(0);
    }
  });

  it('launch with trust off, the Agent Hub name and no Coder getting started', () => {
    expect(codeServerDefaultArgv()).toEqual([
      '--disable-workspace-trust',
      '--app-name',
      'Agent Hub',
      '--disable-getting-started-override',
    ]);
  });

  it('enforce the AI switch-off and default the quiet first open, theme and fonts', () => {
    expect(managedMachineSettings(null).settings).toEqual({
      'workbench.statusBar.visible': false,
      'workbench.startupEditor': 'none',
      'workbench.experimental.modernUI': false,
      'workbench.welcomePage.walkthroughs.openOnInstall': false,
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'extensions.ignoreRecommendations': true,
      'workbench.tips.enabled': false,
      'workbench.colorTheme': 'agent-hub-dark',
      'editor.fontFamily': fonts.mono,
      'terminal.integrated.fontFamily': fonts.mono,
      'debug.console.fontFamily': fonts.mono,
      'markdown.preview.fontFamily': fonts.sans,
      'chat.disableAIFeatures': true,
    });
    expect(managedMachineSettings(null).overridden).toEqual([]);
  });

  it('put the enforced keys in the window workspace too', () => {
    expect(enforcedWorkspaceSettings()).toEqual({ 'chat.disableAIFeatures': true });
  });

  it("leave out a default the user's settings.json sets, but keep enforced keys", () => {
    const managed = managedMachineSettings(
      '{\n  // comment\n  "workbench.startupEditor": "welcomePage",\n  "chat.disableAIFeatures": false,\n}',
    );
    expect(managed.settings).not.toHaveProperty('workbench.startupEditor');
    expect(managed.settings['workbench.tips.enabled']).toBe(false);
    expect(managed.settings['chat.disableAIFeatures']).toBe(true);
    expect(managed.overridden).toEqual(['chat.disableAIFeatures']);
  });

  it('keep a theme the user chose in their settings.json', () => {
    const managed = managedMachineSettings('{"workbench.colorTheme": "Default Dark Modern"}');
    expect(managed.settings).not.toHaveProperty('workbench.colorTheme');
    expect(managed.settings['editor.fontFamily']).toBe(fonts.mono);
  });

  it('give an existing profile the Agent Hub theme when it never chose one', () => {
    const before = machineSettingsText({
      'workbench.startupEditor': 'none',
      'chat.disableAIFeatures': true,
    });
    expect(managedMachineSettings('{"editor.tabSize": 2}', before).settings).toMatchObject({
      'workbench.colorTheme': 'agent-hub-dark',
    });
  });

  it('carry over a default the user changed in the editor, which writes to the machine file', () => {
    const previous = managedMachineSettings(null).settings;
    const picked = machineSettingsText({ ...previous, 'workbench.colorTheme': 'Solarized Dark' });
    const managed = managedMachineSettings(null, picked);
    expect(managed.settings['workbench.colorTheme']).toBe('Solarized Dark');
    expect(managed.settings['editor.fontFamily']).toBe(fonts.mono);
    // Enforced keys are never carried over.
    const edited = machineSettingsText({ ...previous, 'chat.disableAIFeatures': false });
    expect(managedMachineSettings(null, edited).settings['chat.disableAIFeatures']).toBe(true);
    // The user's settings.json still wins over a carried-over value.
    expect(
      managedMachineSettings('{"workbench.colorTheme": "Monokai"}', picked).settings,
    ).not.toHaveProperty('workbench.colorTheme');
  });

  it('apply every default when the previous machine file does not parse', () => {
    expect(managedMachineSettings(null, '{ "workbench.colorTheme": ').settings).toEqual(
      managedMachineSettings(null).settings,
    );
  });

  it('report nothing overridden when the user value already matches', () => {
    expect(managedMachineSettings('{"chat.disableAIFeatures": true}').overridden).toEqual([]);
  });

  it('apply every default when the user file does not parse', () => {
    expect(managedMachineSettings('{ "workbench.startupEditor": ').settings).toEqual(
      managedMachineSettings(null).settings,
    );
    expect(managedMachineSettings('[]').settings).toEqual(managedMachineSettings(null).settings);
  });

  it('write a commented settings file that parses back to the settings', () => {
    const { settings } = managedMachineSettings(null);
    const text = machineSettingsText(settings);
    expect(text.startsWith('// Written by Agent Hub')).toBe(true);
    expect(parse(text)).toEqual(settings);
  });

  it('keep the enforced keys out of a settings import', () => {
    expect(enforcedImportReason('chat.disableAIFeatures')).toBe('set by Agent Hub');
    expect(enforcedImportReason('security.workspace.trust.enabled')).toBe('set by Agent Hub');
    expect(enforcedImportReason('security.workspace.trust.startupPrompt')).toBe('set by Agent Hub');
    expect(enforcedImportReason('github.copilot.enable')).toBe('Copilot is off in Code mode');
    expect(enforcedImportReason('workbench.startupEditor')).toBeNull();
    expect(enforcedImportReason('editor.inlineSuggest.enabled')).toBeNull();
  });
});

it('lets the user restore the editor status bar and preserves that choice on restart', () => {
  expect(
    managedMachineSettings('{"workbench.statusBar.visible":true}').settings,
  ).not.toHaveProperty('workbench.statusBar.visible');
  expect(
    managedMachineSettings(null, '{"workbench.statusBar.visible":true}').settings[
      'workbench.statusBar.visible'
    ],
  ).toBe(true);
});
