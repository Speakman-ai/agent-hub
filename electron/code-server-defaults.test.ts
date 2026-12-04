import { parse } from 'jsonc-parser';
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

  it('enforce the AI switch-off and default the quiet first open', () => {
    expect(managedMachineSettings(null).settings).toEqual({
      'workbench.startupEditor': 'none',
      'workbench.welcomePage.walkthroughs.openOnInstall': false,
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'chat.agentsControl.enabled': false,
      'extensions.ignoreRecommendations': true,
      'workbench.tips.enabled': false,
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
