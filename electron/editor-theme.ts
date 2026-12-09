/**
 * The Agent Hub color theme for the Code mode editor, built from the shared
 * design tokens. `npm run generate:design-tokens` writes it into the bundled
 * extension (electron/vscode-extension/themes/), and design-tokens.test.ts
 * fails when the committed file is stale.
 *
 * Surfaces follow the approved Code mode layout: the editor and terminal sit
 * on `canvas`, bars and side areas on `subtle`, hairlines in `borderMuted`,
 * the accent marks focus and the active tab. Colors only: shapes and sizes
 * come from the editor build's style patch.
 */
import { colors, palette, syntax } from '../shared/designTokens.js';
import { textMateTokenColors, type TextMateRule } from '../shared/syntaxHighlight.js';

export const EDITOR_THEME_ID = 'agent-hub-dark';
export const EDITOR_THEME_LABEL = 'Agent Hub Dark';
/** Path of the generated theme inside the extension. */
export const EDITOR_THEME_PATH = 'themes/agent-hub-dark-color-theme.json';

/** `#rrggbb` with an alpha, as the `#rrggbbaa` VS Code themes take. */
export function hexAlpha(hex: string, alpha: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`hexAlpha expects #rrggbb, got ${hex}`);
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
  return `${hex.toLowerCase()}${a.toString(16).padStart(2, '0')}`;
}

const TRANSPARENT = '#00000000';

/**
 * Colors the bundled extension contributes, so its editor additions follow
 * the theme. package.json gives each a default that points at a standard
 * theme color, so they also work under any other theme.
 */
export const EXTENSION_COLORS = {
  'agentHub.agentChange.addedBorder': {
    description: 'Bar beside lines an agent turn added, while they wait for Accept or Reject.',
    fallback: 'editorGutter.addedBackground',
    value: syntax.inserted,
  },
  'agentHub.agentChange.modifiedBorder': {
    description: 'Bar beside lines an agent turn changed, while they wait for Accept or Reject.',
    fallback: 'editorGutter.modifiedBackground',
    value: colors.accent,
  },
  'agentHub.agentChange.deletedBorder': {
    description: 'Line where an agent turn removed lines, while it waits for Accept or Reject.',
    fallback: 'editorGutter.deletedBackground',
    value: colors.danger,
  },
  'agentHub.inlineEdit.border': {
    description: 'Bar beside the lines an inline edit is rewriting.',
    fallback: 'charts.purple',
    value: colors.done,
  },
} as const;

/** package.json `contributes.colors` for EXTENSION_COLORS. */
export function contributedColors(): Array<{
  id: string;
  description: string;
  defaults: { dark: string; light: string; highContrast: string; highContrastLight: string };
}> {
  return Object.entries(EXTENSION_COLORS).map(([id, c]) => ({
    id,
    description: c.description,
    defaults: {
      dark: c.fallback,
      light: c.fallback,
      highContrast: c.fallback,
      highContrastLight: c.fallback,
    },
  }));
}

/** package.json `contributes.themes`. */
export function contributedThemes(): Array<{
  id: string;
  label: string;
  uiTheme: string;
  path: string;
}> {
  return [
    {
      id: EDITOR_THEME_ID,
      label: EDITOR_THEME_LABEL,
      uiTheme: 'vs-dark',
      path: `./${EDITOR_THEME_PATH}`,
    },
  ];
}

const c = colors;
const p = palette;

/** Workbench colors. Every key the theme must set is listed in REQUIRED_THEME_COLOR_KEYS. */
export function workbenchColors(): Record<string, string> {
  const selection = hexAlpha(c.accent, 0.25);
  const insertedLine = hexAlpha(c.success, 0.12);
  const removedLine = hexAlpha(c.danger, 0.1);
  const theme: Record<string, string> = {
    // Base
    foreground: c.fg,
    descriptionForeground: c.muted,
    disabledForeground: p.gray500,
    errorForeground: c.danger,
    focusBorder: c.accent,
    contrastBorder: TRANSPARENT,
    'icon.foreground': c.muted,
    'selection.background': selection,
    'widget.border': c.border,
    'widget.shadow': hexAlpha(p.gray950, 0.6),
    'sash.hoverBorder': c.accent,
    'textLink.foreground': c.accent,
    'textLink.activeForeground': p.sky300,
    'textPreformat.foreground': syntax.string,
    'textPreformat.background': c.overlay,
    'textCodeBlock.background': c.subtle,
    'textBlockQuote.background': c.subtle,
    'textBlockQuote.border': c.border,
    'textSeparator.foreground': c.border,
    'progressBar.background': c.accent,

    // Editor
    'editor.background': c.canvas,
    'editor.foreground': syntax.plain,
    'editorLineNumber.foreground': p.gray500,
    'editorLineNumber.activeForeground': c.fg,
    'editorCursor.foreground': c.accent,
    'editor.selectionBackground': selection,
    'editor.inactiveSelectionBackground': hexAlpha(c.accent, 0.12),
    'editor.selectionHighlightBackground': hexAlpha(c.accent, 0.12),
    'editor.wordHighlightBackground': hexAlpha(p.gray400, 0.15),
    'editor.wordHighlightStrongBackground': hexAlpha(c.accent, 0.18),
    'editor.findMatchBackground': hexAlpha(c.attention, 0.35),
    'editor.findMatchHighlightBackground': hexAlpha(c.attention, 0.18),
    'editor.findRangeHighlightBackground': hexAlpha(c.accent, 0.08),
    'editor.lineHighlightBackground': c.subtle,
    'editor.lineHighlightBorder': TRANSPARENT,
    'editor.rangeHighlightBackground': hexAlpha(c.accent, 0.08),
    'editor.hoverHighlightBackground': hexAlpha(c.accent, 0.12),
    'editorLink.activeForeground': c.accent,
    'editorWhitespace.foreground': p.gray700,
    'editorIndentGuide.background1': c.borderMuted,
    'editorIndentGuide.activeBackground1': c.border,
    'editorRuler.foreground': c.borderMuted,
    'editorBracketMatch.background': hexAlpha(c.accent, 0.15),
    'editorBracketMatch.border': hexAlpha(c.accent, 0.5),
    // Brackets keep the punctuation color at every depth, as in chat code blocks.
    'editorBracketHighlight.foreground1': syntax.punctuation,
    'editorBracketHighlight.foreground2': syntax.punctuation,
    'editorBracketHighlight.foreground3': syntax.punctuation,
    'editorBracketHighlight.foreground4': syntax.punctuation,
    'editorBracketHighlight.foreground5': syntax.punctuation,
    'editorBracketHighlight.foreground6': syntax.punctuation,
    'editorBracketHighlight.unexpectedBracket.foreground': c.danger,
    'editorCodeLens.foreground': p.gray500,
    'editorGhostText.foreground': p.gray500,
    'editorInlayHint.foreground': c.muted,
    'editorInlayHint.background': hexAlpha(p.gray800, 0.6),
    'editorError.foreground': c.danger,
    'editorWarning.foreground': c.attention,
    'editorInfo.foreground': c.accent,
    'editorHint.foreground': c.muted,
    'editorUnnecessaryCode.opacity': `${palette.black}aa`,
    'editorGutter.background': c.canvas,
    'editorGutter.addedBackground': c.success,
    'editorGutter.modifiedBackground': c.accent,
    'editorGutter.deletedBackground': c.danger,
    'editorGutter.foldingControlForeground': c.muted,
    'editorOverviewRuler.border': TRANSPARENT,
    'editorOverviewRuler.addedForeground': hexAlpha(c.success, 0.6),
    'editorOverviewRuler.modifiedForeground': hexAlpha(c.accent, 0.6),
    'editorOverviewRuler.deletedForeground': hexAlpha(c.danger, 0.6),
    'editorOverviewRuler.errorForeground': c.danger,
    'editorOverviewRuler.warningForeground': c.attention,
    'editorOverviewRuler.infoForeground': c.accent,
    'editorOverviewRuler.findMatchForeground': hexAlpha(c.attention, 0.6),
    'editorOverviewRuler.selectionHighlightForeground': hexAlpha(c.accent, 0.5),
    'editorStickyScroll.background': c.canvas,
    'editorStickyScroll.shadow': hexAlpha(p.gray950, 0.6),
    'editorStickyScrollHover.background': c.subtle,
    'editorWidget.background': c.subtle,
    'editorWidget.foreground': c.fg,
    'editorWidget.border': c.border,
    'editorWidget.resizeBorder': c.accent,
    'editorSuggestWidget.background': c.subtle,
    'editorSuggestWidget.foreground': c.fg,
    'editorSuggestWidget.border': c.border,
    'editorSuggestWidget.selectedBackground': c.overlay,
    'editorSuggestWidget.selectedForeground': c.fg,
    'editorSuggestWidget.highlightForeground': c.accent,
    'editorSuggestWidget.focusHighlightForeground': c.accent,
    'editorHoverWidget.background': c.subtle,
    'editorHoverWidget.foreground': c.fg,
    'editorHoverWidget.border': c.border,
    'editorHoverWidget.statusBarBackground': c.overlay,
    'editorMarkerNavigation.background': c.subtle,
    'editorMarkerNavigationError.background': c.danger,
    'editorMarkerNavigationWarning.background': c.attention,
    'editorMarkerNavigationInfo.background': c.accent,
    'editorLightBulb.foreground': c.attention,
    'editorLightBulbAutoFix.foreground': c.accent,
    'editorGroup.border': c.borderMuted,
    'editorGroup.dropBackground': hexAlpha(c.accent, 0.12),
    'editorGroupHeader.tabsBackground': c.subtle,
    'editorGroupHeader.tabsBorder': c.borderMuted,
    'editorGroupHeader.noTabsBackground': c.subtle,
    'editorGroupHeader.border': c.borderMuted,
    'editorPane.background': c.canvas,
    'breadcrumb.background': c.canvas,
    'breadcrumb.foreground': c.muted,
    'breadcrumb.focusForeground': c.fg,
    'breadcrumb.activeSelectionForeground': c.fg,
    'breadcrumbPicker.background': c.subtle,
    'minimap.background': c.canvas,
    'minimap.selectionHighlight': hexAlpha(c.accent, 0.4),
    'minimap.findMatchHighlight': hexAlpha(c.attention, 0.5),
    'minimap.errorHighlight': c.danger,
    'minimap.warningHighlight': c.attention,
    'minimapSlider.background': hexAlpha(p.gray600, 0.25),
    'minimapSlider.hoverBackground': hexAlpha(p.gray600, 0.4),
    'minimapSlider.activeBackground': hexAlpha(p.gray600, 0.5),
    'minimapGutter.addedBackground': c.success,
    'minimapGutter.modifiedBackground': c.accent,
    'minimapGutter.deletedBackground': c.danger,

    // Peek views and review comments
    'peekView.border': c.accent,
    'peekViewTitle.background': c.subtle,
    'peekViewTitleLabel.foreground': c.fg,
    'peekViewTitleDescription.foreground': c.muted,
    'peekViewEditor.background': c.canvas,
    'peekViewEditor.matchHighlightBackground': hexAlpha(c.attention, 0.25),
    'peekViewEditorGutter.background': c.canvas,
    'peekViewResult.background': c.subtle,
    'peekViewResult.fileForeground': c.fg,
    'peekViewResult.lineForeground': c.muted,
    'peekViewResult.selectionBackground': c.overlay,
    'peekViewResult.selectionForeground': c.fg,
    'peekViewResult.matchHighlightBackground': hexAlpha(c.attention, 0.25),
    'editorCommentsWidget.resolvedBorder': c.border,
    'editorCommentsWidget.unresolvedBorder': c.accent,
    'editorCommentsWidget.rangeBackground': hexAlpha(c.accent, 0.1),
    'editorCommentsWidget.rangeActiveBackground': hexAlpha(c.accent, 0.18),
    'editorCommentsWidget.replyInputBackground': c.canvas,
    'commentsView.resolvedIcon': c.muted,
    'commentsView.unresolvedIcon': c.accent,

    // Diff
    'diffEditor.insertedTextBackground': hexAlpha(c.success, 0.22),
    'diffEditor.removedTextBackground': hexAlpha(c.danger, 0.22),
    'diffEditor.insertedLineBackground': insertedLine,
    'diffEditor.removedLineBackground': removedLine,
    'diffEditorGutter.insertedLineBackground': hexAlpha(c.success, 0.2),
    'diffEditorGutter.removedLineBackground': hexAlpha(c.danger, 0.18),
    'diffEditorOverview.insertedForeground': hexAlpha(c.success, 0.6),
    'diffEditorOverview.removedForeground': hexAlpha(c.danger, 0.6),
    'diffEditor.border': c.borderMuted,
    'diffEditor.diagonalFill': hexAlpha(p.gray700, 0.5),
    'diffEditor.unchangedRegionBackground': c.subtle,
    'diffEditor.unchangedRegionForeground': c.muted,
    'diffEditor.unchangedCodeBackground': hexAlpha(p.gray800, 0.3),
    'diffEditor.move.border': hexAlpha(c.done, 0.6),
    'diffEditor.moveActive.border': c.done,
    'multiDiffEditor.headerBackground': c.subtle,
    'multiDiffEditor.background': c.canvas,
    'multiDiffEditor.border': c.borderMuted,

    // Merge conflicts and the merge editor
    'merge.currentHeaderBackground': hexAlpha(c.success, 0.35),
    'merge.currentContentBackground': hexAlpha(c.success, 0.12),
    'merge.incomingHeaderBackground': hexAlpha(c.accent, 0.35),
    'merge.incomingContentBackground': hexAlpha(c.accent, 0.12),
    'merge.commonHeaderBackground': hexAlpha(p.gray500, 0.35),
    'merge.commonContentBackground': hexAlpha(p.gray500, 0.12),
    'merge.border': c.border,
    'editorOverviewRuler.currentContentForeground': hexAlpha(c.success, 0.6),
    'editorOverviewRuler.incomingContentForeground': hexAlpha(c.accent, 0.6),
    'editorOverviewRuler.commonContentForeground': hexAlpha(p.gray500, 0.6),
    'mergeEditor.change.background': hexAlpha(c.accent, 0.12),
    'mergeEditor.change.word.background': hexAlpha(c.accent, 0.25),
    'mergeEditor.changeBase.background': hexAlpha(c.danger, 0.12),
    'mergeEditor.changeBase.word.background': hexAlpha(c.danger, 0.25),
    'mergeEditor.conflict.unhandledUnfocused.border': hexAlpha(c.attention, 0.5),
    'mergeEditor.conflict.unhandledFocused.border': c.attention,
    'mergeEditor.conflict.handledUnfocused.border': hexAlpha(c.success, 0.4),
    'mergeEditor.conflict.handledFocused.border': c.success,
    'mergeEditor.conflict.handled.minimapOverViewRuler': hexAlpha(c.success, 0.6),
    'mergeEditor.conflict.unhandled.minimapOverViewRuler': hexAlpha(c.attention, 0.6),
    'mergeEditor.conflictingLines.background': hexAlpha(c.attention, 0.12),

    // Side bar and views
    'sideBar.background': c.subtle,
    'sideBar.foreground': c.fg,
    'sideBar.border': c.borderMuted,
    'sideBar.dropBackground': hexAlpha(c.accent, 0.12),
    'sideBarTitle.foreground': c.muted,
    'sideBarSectionHeader.background': c.subtle,
    'sideBarSectionHeader.foreground': c.muted,
    'sideBarSectionHeader.border': c.borderMuted,
    'sideBarActivityBarTop.border': c.borderMuted,
    'sideBarStickyScroll.background': c.subtle,
    'panelSectionHeader.background': c.subtle,
    'panelSection.border': c.borderMuted,
    'tree.indentGuidesStroke': c.border,
    'tree.inactiveIndentGuidesStroke': c.borderMuted,

    // Activity bar
    'activityBar.background': c.canvas,
    'activityBar.foreground': c.fg,
    'activityBar.inactiveForeground': p.gray500,
    'activityBar.border': c.borderMuted,
    'activityBar.activeBorder': c.accent,
    'activityBar.activeBackground': TRANSPARENT,
    'activityBar.activeFocusBorder': c.accent,
    'activityBarBadge.background': c.accent,
    'activityBarBadge.foreground': c.canvas,
    'activityBarTop.foreground': c.fg,
    'activityBarTop.inactiveForeground': p.gray500,
    'activityBarTop.activeBorder': c.accent,

    // Tabs
    'tab.activeBackground': c.subtle,
    'tab.activeForeground': c.fg,
    'tab.activeBorder': c.accent,
    'tab.activeBorderTop': TRANSPARENT,
    'tab.inactiveBackground': c.subtle,
    'tab.inactiveForeground': c.muted,
    'tab.hoverBackground': c.overlay,
    'tab.hoverForeground': c.fg,
    'tab.border': c.subtle,
    'tab.lastPinnedBorder': c.border,
    'tab.unfocusedActiveBackground': c.subtle,
    'tab.unfocusedActiveForeground': c.fg,
    'tab.unfocusedActiveBorder': hexAlpha(c.accent, 0.5),
    'tab.unfocusedActiveBorderTop': TRANSPARENT,
    'tab.unfocusedInactiveBackground': c.subtle,
    'tab.unfocusedInactiveForeground': c.muted,
    'tab.unfocusedHoverBackground': c.overlay,
    'tab.activeModifiedBorder': c.attention,
    'tab.inactiveModifiedBorder': hexAlpha(c.attention, 0.5),
    'tab.dragAndDropBorder': c.accent,
    'tab.selectedBackground': c.subtle,
    'tab.selectedForeground': c.fg,
    'tab.selectedBorderTop': TRANSPARENT,

    // Panel
    'panel.background': c.canvas,
    'panel.border': c.borderMuted,
    'panel.dropBorder': c.accent,
    'panelTitle.activeForeground': c.fg,
    'panelTitle.inactiveForeground': c.muted,
    'panelTitle.activeBorder': c.accent,
    'panelInput.border': c.border,
    'panelStickyScroll.background': c.canvas,
    'outputView.background': c.canvas,

    // Status bar
    'statusBar.background': c.subtle,
    'statusBar.foreground': c.muted,
    'statusBar.border': c.borderMuted,
    'statusBar.focusBorder': c.accent,
    'statusBar.noFolderBackground': c.subtle,
    'statusBar.noFolderForeground': c.muted,
    'statusBar.noFolderBorder': c.borderMuted,
    'statusBar.debuggingBackground': p.amber900,
    'statusBar.debuggingForeground': c.fg,
    'statusBar.debuggingBorder': c.borderMuted,
    'statusBarItem.hoverBackground': c.overlay,
    'statusBarItem.hoverForeground': c.fg,
    'statusBarItem.activeBackground': p.gray700,
    'statusBarItem.focusBorder': c.accent,
    'statusBarItem.remoteBackground': c.subtle,
    'statusBarItem.remoteForeground': c.accent,
    'statusBarItem.remoteHoverBackground': c.overlay,
    'statusBarItem.errorBackground': p.red900,
    'statusBarItem.errorForeground': c.fg,
    'statusBarItem.errorHoverBackground': p.red900,
    'statusBarItem.warningBackground': p.amber900,
    'statusBarItem.warningForeground': c.fg,
    'statusBarItem.warningHoverBackground': p.amber900,
    'statusBarItem.prominentBackground': c.overlay,
    'statusBarItem.prominentForeground': c.fg,
    'statusBarItem.prominentHoverBackground': p.gray700,
    'statusBarItem.compactHoverBackground': c.overlay,

    // Title area, menus, command center
    'titleBar.activeBackground': c.subtle,
    'titleBar.activeForeground': c.fg,
    'titleBar.inactiveBackground': c.subtle,
    'titleBar.inactiveForeground': c.muted,
    'titleBar.border': c.borderMuted,
    'menubar.selectionBackground': c.overlay,
    'menubar.selectionForeground': c.fg,
    'menu.background': c.subtle,
    'menu.foreground': c.fg,
    'menu.selectionBackground': c.overlay,
    'menu.selectionForeground': c.fg,
    'menu.separatorBackground': c.borderMuted,
    'menu.border': c.border,
    'commandCenter.background': c.canvas,
    'commandCenter.foreground': c.muted,
    'commandCenter.activeBackground': c.overlay,
    'commandCenter.activeForeground': c.fg,
    'commandCenter.border': c.borderMuted,
    'commandCenter.activeBorder': c.border,
    'commandCenter.inactiveForeground': p.gray500,
    'commandCenter.inactiveBorder': c.borderMuted,
    'quickInput.background': c.subtle,
    'quickInput.foreground': c.fg,
    'quickInputTitle.background': c.overlay,
    'quickInputList.focusBackground': c.overlay,
    'quickInputList.focusForeground': c.fg,
    'quickInputList.focusIconForeground': c.fg,
    'pickerGroup.foreground': c.accent,
    'pickerGroup.border': c.borderMuted,
    'keybindingLabel.background': c.overlay,
    'keybindingLabel.foreground': c.fg,
    'keybindingLabel.border': c.border,
    'keybindingLabel.bottomBorder': c.border,

    // Inputs and controls
    'input.background': c.inset,
    'input.foreground': c.fg,
    'input.border': c.border,
    'input.placeholderForeground': p.gray500,
    'inputOption.activeBackground': hexAlpha(c.accent, 0.2),
    'inputOption.activeBorder': c.accent,
    'inputOption.activeForeground': c.fg,
    'inputOption.hoverBackground': c.overlay,
    'inputValidation.errorBackground': p.red900,
    'inputValidation.errorForeground': c.fg,
    'inputValidation.errorBorder': c.danger,
    'inputValidation.warningBackground': p.amber900,
    'inputValidation.warningForeground': c.fg,
    'inputValidation.warningBorder': c.attention,
    'inputValidation.infoBackground': p.gray800,
    'inputValidation.infoForeground': c.fg,
    'inputValidation.infoBorder': c.accent,
    'dropdown.background': c.inset,
    'dropdown.listBackground': c.subtle,
    'dropdown.foreground': c.fg,
    'dropdown.border': c.border,
    'checkbox.background': c.inset,
    'checkbox.foreground': c.fg,
    'checkbox.border': c.border,
    'checkbox.selectBackground': c.subtle,
    'checkbox.selectBorder': c.accent,
    'radio.activeBackground': hexAlpha(c.accent, 0.2),
    'radio.activeForeground': c.fg,
    'radio.activeBorder': c.accent,
    'radio.inactiveForeground': c.muted,
    'radio.inactiveBorder': c.border,
    'toolbar.hoverBackground': c.overlay,
    'toolbar.activeBackground': p.gray700,
    'settings.headerForeground': c.fg,
    'settings.modifiedItemIndicator': c.accent,
    'settings.dropdownBackground': c.inset,
    'settings.dropdownBorder': c.border,
    'settings.checkboxBackground': c.inset,
    'settings.checkboxBorder': c.border,
    'settings.textInputBackground': c.inset,
    'settings.textInputBorder': c.border,
    'settings.numberInputBackground': c.inset,
    'settings.numberInputBorder': c.border,
    'settings.focusedRowBackground': hexAlpha(p.gray800, 0.5),
    'settings.rowHoverBackground': hexAlpha(p.gray800, 0.4),
    'settings.focusedRowBorder': c.accent,

    // Lists and trees
    'list.activeSelectionBackground': c.overlay,
    'list.activeSelectionForeground': c.fg,
    'list.activeSelectionIconForeground': c.fg,
    'list.inactiveSelectionBackground': c.overlay,
    'list.inactiveSelectionForeground': c.fg,
    'list.focusBackground': c.overlay,
    'list.focusForeground': c.fg,
    'list.focusOutline': c.accent,
    'list.inactiveFocusOutline': TRANSPARENT,
    'list.focusAndSelectionOutline': c.accent,
    'list.hoverBackground': hexAlpha(p.gray800, 0.6),
    'list.hoverForeground': c.fg,
    'list.highlightForeground': c.accent,
    'list.focusHighlightForeground': c.accent,
    'list.invalidItemForeground': c.danger,
    'list.errorForeground': c.danger,
    'list.warningForeground': c.attention,
    'list.deemphasizedForeground': c.muted,
    'list.dropBackground': hexAlpha(c.accent, 0.12),
    'listFilterWidget.background': c.subtle,
    'listFilterWidget.outline': c.accent,
    'listFilterWidget.noMatchesOutline': c.danger,

    // Buttons and badges
    'button.background': c.accent,
    'button.foreground': c.canvas,
    'button.hoverBackground': p.sky300,
    'button.border': TRANSPARENT,
    'button.separator': hexAlpha(c.canvas, 0.4),
    'button.secondaryBackground': c.overlay,
    'button.secondaryForeground': c.fg,
    'button.secondaryHoverBackground': p.gray700,
    'badge.background': c.overlay,
    'badge.foreground': c.fg,
    'extensionButton.prominentBackground': c.accent,
    'extensionButton.prominentForeground': c.canvas,
    'extensionButton.prominentHoverBackground': p.sky300,
    'extensionBadge.remoteBackground': c.accent,
    'extensionBadge.remoteForeground': c.canvas,
    'extensionIcon.starForeground': c.attention,
    'extensionIcon.verifiedForeground': c.accent,

    // Notifications
    'notifications.background': c.subtle,
    'notifications.foreground': c.fg,
    'notifications.border': c.borderMuted,
    'notificationCenter.border': c.border,
    'notificationCenterHeader.background': c.overlay,
    'notificationCenterHeader.foreground': c.fg,
    'notificationToast.border': c.border,
    'notificationLink.foreground': c.accent,
    'notificationsErrorIcon.foreground': c.danger,
    'notificationsWarningIcon.foreground': c.attention,
    'notificationsInfoIcon.foreground': c.accent,

    // Scrollbars
    'scrollbar.shadow': TRANSPARENT,
    'scrollbarSlider.background': hexAlpha(p.gray700, 0.6),
    'scrollbarSlider.hoverBackground': hexAlpha(p.gray600, 0.8),
    'scrollbarSlider.activeBackground': p.gray600,

    // Terminal
    'terminal.background': c.canvas,
    'terminal.foreground': c.fg,
    'terminal.border': c.borderMuted,
    'terminal.selectionBackground': selection,
    'terminal.inactiveSelectionBackground': hexAlpha(c.accent, 0.12),
    'terminal.findMatchBackground': hexAlpha(c.attention, 0.35),
    'terminal.findMatchHighlightBackground': hexAlpha(c.attention, 0.18),
    'terminalCursor.foreground': c.accent,
    'terminal.dropBackground': hexAlpha(c.accent, 0.12),
    'terminal.tab.activeBorder': c.accent,
    'terminalCommandDecoration.defaultBackground': p.gray500,
    'terminalCommandDecoration.successBackground': c.success,
    'terminalCommandDecoration.errorBackground': c.danger,
    'terminalOverviewRuler.cursorForeground': hexAlpha(c.accent, 0.6),
    'terminal.ansiBlack': p.gray600,
    'terminal.ansiRed': p.red400,
    'terminal.ansiGreen': p.emerald400,
    'terminal.ansiYellow': p.amber400,
    'terminal.ansiBlue': p.blue400,
    'terminal.ansiMagenta': p.violet400,
    'terminal.ansiCyan': p.sky400,
    'terminal.ansiWhite': p.gray200,
    'terminal.ansiBrightBlack': p.gray500,
    'terminal.ansiBrightRed': p.red300,
    'terminal.ansiBrightGreen': p.emerald300,
    'terminal.ansiBrightYellow': p.amber300,
    'terminal.ansiBrightBlue': p.blue300,
    'terminal.ansiBrightMagenta': p.violet300,
    'terminal.ansiBrightCyan': p.sky300,
    'terminal.ansiBrightWhite': p.white,

    // Source control and file decorations
    'gitDecoration.addedResourceForeground': c.success,
    'gitDecoration.modifiedResourceForeground': c.attention,
    'gitDecoration.deletedResourceForeground': c.danger,
    'gitDecoration.renamedResourceForeground': c.accent,
    'gitDecoration.untrackedResourceForeground': c.success,
    'gitDecoration.ignoredResourceForeground': p.gray500,
    'gitDecoration.conflictingResourceForeground': c.done,
    'gitDecoration.stageModifiedResourceForeground': c.attention,
    'gitDecoration.stageDeletedResourceForeground': c.danger,
    'gitDecoration.submoduleResourceForeground': c.muted,
    'scm.historyItemAdditionsForeground': c.success,
    'scm.historyItemDeletionsForeground': c.danger,

    // Charts (also used by the extension's epic view)
    'charts.foreground': c.fg,
    'charts.lines': c.border,
    'charts.red': c.danger,
    'charts.blue': c.accent,
    'charts.yellow': c.attention,
    'charts.orange': p.amber500,
    'charts.green': c.success,
    'charts.purple': c.done,

    // Debugging
    'debugToolBar.background': c.subtle,
    'debugToolBar.border': c.border,
    'debugIcon.breakpointForeground': c.danger,
    'editor.stackFrameHighlightBackground': hexAlpha(c.attention, 0.15),
    'editor.focusedStackFrameHighlightBackground': hexAlpha(c.success, 0.15),

    // Welcome and walkthrough surfaces
    'welcomePage.background': c.canvas,
    'welcomePage.tileBackground': c.subtle,
    'welcomePage.tileHoverBackground': c.overlay,
    'welcomePage.tileBorder': c.borderMuted,
    'walkThrough.embeddedEditorBackground': c.subtle,
  };
  for (const [id, color] of Object.entries(EXTENSION_COLORS)) theme[id] = color.value;
  return theme;
}

/**
 * Semantic token colors for language servers that send them (TypeScript and
 * others). Readonly variables stay in the variable color, so every `const`
 * does not turn into a constant.
 */
export function semanticTokenColors(): Record<string, string> {
  return {
    'variable.readonly': syntax.variable,
    'property.readonly': syntax.property,
    'variable.defaultLibrary': syntax.type,
    enumMember: syntax.constant,
    parameter: syntax.parameter,
    typeParameter: syntax.type,
    decorator: syntax.meta,
  };
}

export interface EditorTheme {
  $schema: string;
  name: string;
  type: 'dark';
  semanticHighlighting: true;
  colors: Record<string, string>;
  tokenColors: TextMateRule[];
  semanticTokenColors: Record<string, string>;
}

export function agentHubDarkTheme(): EditorTheme {
  return {
    $schema: 'vscode://schemas/color-theme',
    name: EDITOR_THEME_LABEL,
    type: 'dark',
    semanticHighlighting: true,
    colors: workbenchColors(),
    tokenColors: [
      {
        name: 'plain',
        scope: ['source', 'text'],
        settings: { foreground: syntax.plain },
      },
      ...textMateTokenColors(),
    ],
    semanticTokenColors: semanticTokenColors(),
  };
}

/** The theme file as committed: two-space JSON with a trailing newline. */
export function editorThemeText(): string {
  return `${JSON.stringify(agentHubDarkTheme(), null, 2)}\n`;
}

/**
 * Keys the theme must set, grouped by the part of the editor they paint. The
 * test fails if any is missing, so a part never falls back to the stock
 * theme's colors.
 */
export const REQUIRED_THEME_COLOR_KEYS: Record<string, readonly string[]> = {
  base: ['foreground', 'focusBorder', 'descriptionForeground', 'icon.foreground', 'widget.border'],
  editor: [
    'editor.background',
    'editor.foreground',
    'editorLineNumber.foreground',
    'editorLineNumber.activeForeground',
    'editorCursor.foreground',
    'editor.selectionBackground',
    'editor.inactiveSelectionBackground',
    'editor.lineHighlightBackground',
    'editor.findMatchBackground',
    'editor.findMatchHighlightBackground',
    'editorIndentGuide.background1',
    'editorIndentGuide.activeBackground1',
    'editorWidget.background',
    'editorWidget.border',
    'editorSuggestWidget.background',
    'editorSuggestWidget.selectedBackground',
    'editorHoverWidget.background',
    'editorGhostText.foreground',
    'editorGutter.background',
    'editorGutter.addedBackground',
    'editorGutter.modifiedBackground',
    'editorGutter.deletedBackground',
    'editorError.foreground',
    'editorWarning.foreground',
    'editorInfo.foreground',
    'editorGroupHeader.tabsBackground',
    'editorGroup.border',
    'breadcrumb.foreground',
    'peekView.border',
    'editorCommentsWidget.unresolvedBorder',
    'editorCommentsWidget.rangeBackground',
  ],
  sideBar: [
    'sideBar.background',
    'sideBar.foreground',
    'sideBar.border',
    'sideBarTitle.foreground',
    'sideBarSectionHeader.background',
    'sideBarSectionHeader.foreground',
  ],
  activityBar: [
    'activityBar.background',
    'activityBar.foreground',
    'activityBar.inactiveForeground',
    'activityBar.activeBorder',
    'activityBarBadge.background',
    'activityBarBadge.foreground',
  ],
  tabs: [
    'tab.activeBackground',
    'tab.activeForeground',
    'tab.activeBorder',
    'tab.activeBorderTop',
    'tab.inactiveBackground',
    'tab.inactiveForeground',
    'tab.hoverBackground',
    'tab.border',
    'tab.unfocusedActiveForeground',
    'tab.unfocusedInactiveForeground',
  ],
  panel: [
    'panel.background',
    'panel.border',
    'panelTitle.activeForeground',
    'panelTitle.inactiveForeground',
    'panelTitle.activeBorder',
  ],
  statusBar: [
    'statusBar.background',
    'statusBar.foreground',
    'statusBar.border',
    'statusBar.noFolderBackground',
    'statusBar.debuggingBackground',
    'statusBarItem.hoverBackground',
    'statusBarItem.remoteBackground',
    'statusBarItem.remoteForeground',
    'statusBarItem.errorBackground',
    'statusBarItem.errorForeground',
    'statusBarItem.warningBackground',
    'statusBarItem.warningForeground',
  ],
  titleArea: [
    'titleBar.activeBackground',
    'titleBar.activeForeground',
    'titleBar.inactiveBackground',
    'titleBar.inactiveForeground',
    'titleBar.border',
    'commandCenter.background',
    'commandCenter.foreground',
  ],
  inputs: [
    'input.background',
    'input.foreground',
    'input.border',
    'input.placeholderForeground',
    'inputOption.activeBorder',
    'inputValidation.errorBorder',
    'dropdown.background',
    'dropdown.foreground',
    'dropdown.border',
    'checkbox.background',
    'checkbox.border',
  ],
  lists: [
    'list.activeSelectionBackground',
    'list.activeSelectionForeground',
    'list.inactiveSelectionBackground',
    'list.hoverBackground',
    'list.focusOutline',
    'list.highlightForeground',
    'tree.indentGuidesStroke',
  ],
  buttons: [
    'button.background',
    'button.foreground',
    'button.hoverBackground',
    'button.secondaryBackground',
    'button.secondaryForeground',
  ],
  badges: ['badge.background', 'badge.foreground'],
  notifications: [
    'notifications.background',
    'notifications.foreground',
    'notifications.border',
    'notificationCenterHeader.background',
    'notificationToast.border',
    'notificationLink.foreground',
  ],
  menus: [
    'menu.background',
    'menu.foreground',
    'menu.selectionBackground',
    'menu.selectionForeground',
    'menu.separatorBackground',
    'menu.border',
    'quickInput.background',
    'quickInput.foreground',
    'quickInputList.focusBackground',
    'pickerGroup.foreground',
  ],
  scrollbars: [
    'scrollbar.shadow',
    'scrollbarSlider.background',
    'scrollbarSlider.hoverBackground',
    'scrollbarSlider.activeBackground',
  ],
  terminal: [
    'terminal.background',
    'terminal.foreground',
    'terminal.selectionBackground',
    'terminalCursor.foreground',
    'terminal.ansiBlack',
    'terminal.ansiRed',
    'terminal.ansiGreen',
    'terminal.ansiYellow',
    'terminal.ansiBlue',
    'terminal.ansiMagenta',
    'terminal.ansiCyan',
    'terminal.ansiWhite',
    'terminal.ansiBrightBlack',
    'terminal.ansiBrightRed',
    'terminal.ansiBrightGreen',
    'terminal.ansiBrightYellow',
    'terminal.ansiBrightBlue',
    'terminal.ansiBrightMagenta',
    'terminal.ansiBrightCyan',
    'terminal.ansiBrightWhite',
  ],
  diff: [
    'diffEditor.insertedTextBackground',
    'diffEditor.removedTextBackground',
    'diffEditor.insertedLineBackground',
    'diffEditor.removedLineBackground',
    'diffEditorGutter.insertedLineBackground',
    'diffEditorGutter.removedLineBackground',
    'diffEditor.border',
    'diffEditor.diagonalFill',
  ],
  merge: [
    'merge.currentHeaderBackground',
    'merge.currentContentBackground',
    'merge.incomingHeaderBackground',
    'merge.incomingContentBackground',
    'merge.commonHeaderBackground',
    'merge.commonContentBackground',
    'merge.border',
    'mergeEditor.change.background',
    'mergeEditor.change.word.background',
    'mergeEditor.conflict.unhandledFocused.border',
    'mergeEditor.conflict.handledFocused.border',
  ],
  agentHub: Object.keys(EXTENSION_COLORS),
};

/** Minimum contrast ratios the theme is held to (WCAG 2 formula). */
export const CONTRAST_MINIMUM = {
  /** Body text, code, labels and anything the user must read. */
  text: 4.5,
  /**
   * Text that is meant to recede: comments, line numbers, ghost text,
   * placeholders, inactive icons. WCAG's large-text and UI component level.
   */
  secondary: 3,
} as const;

/**
 * Text and background pairs the contrast test checks, by theme key. A
 * translucent background is laid over `over` (default editor.background)
 * first.
 */
export const CONTRAST_PAIRS: ReadonlyArray<{
  fg: string;
  bg: string;
  over?: string;
  min: keyof typeof CONTRAST_MINIMUM;
}> = [
  { fg: 'editor.foreground', bg: 'editor.background', min: 'text' },
  { fg: 'editor.foreground', bg: 'editor.lineHighlightBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'editor.selectionBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'diffEditor.insertedLineBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'diffEditor.removedLineBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'diffEditor.insertedTextBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'diffEditor.removedTextBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'merge.currentContentBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'merge.incomingContentBackground', min: 'text' },
  { fg: 'editor.foreground', bg: 'editor.findMatchBackground', min: 'text' },
  { fg: 'editorLineNumber.foreground', bg: 'editor.background', min: 'secondary' },
  { fg: 'editorLineNumber.activeForeground', bg: 'editor.background', min: 'text' },
  { fg: 'editorGhostText.foreground', bg: 'editor.background', min: 'secondary' },
  { fg: 'editorGhostText.foreground', bg: 'editor.lineHighlightBackground', min: 'secondary' },
  { fg: 'editorCodeLens.foreground', bg: 'editor.background', min: 'secondary' },
  { fg: 'editorWidget.foreground', bg: 'editorWidget.background', min: 'text' },
  { fg: 'editorSuggestWidget.foreground', bg: 'editorSuggestWidget.background', min: 'text' },
  {
    fg: 'editorSuggestWidget.selectedForeground',
    bg: 'editorSuggestWidget.selectedBackground',
    min: 'text',
  },
  {
    fg: 'editorSuggestWidget.highlightForeground',
    bg: 'editorSuggestWidget.background',
    min: 'text',
  },
  { fg: 'editorHoverWidget.foreground', bg: 'editorHoverWidget.background', min: 'text' },
  { fg: 'peekViewTitleLabel.foreground', bg: 'peekViewTitle.background', min: 'text' },
  { fg: 'breadcrumb.foreground', bg: 'breadcrumb.background', min: 'text' },
  { fg: 'sideBar.foreground', bg: 'sideBar.background', min: 'text' },
  { fg: 'sideBarTitle.foreground', bg: 'sideBar.background', min: 'text' },
  { fg: 'sideBarSectionHeader.foreground', bg: 'sideBarSectionHeader.background', min: 'text' },
  { fg: 'descriptionForeground', bg: 'sideBar.background', min: 'text' },
  { fg: 'list.activeSelectionForeground', bg: 'list.activeSelectionBackground', min: 'text' },
  { fg: 'list.inactiveSelectionForeground', bg: 'list.inactiveSelectionBackground', min: 'text' },
  { fg: 'list.highlightForeground', bg: 'sideBar.background', min: 'text' },
  { fg: 'activityBar.foreground', bg: 'activityBar.background', min: 'text' },
  { fg: 'activityBar.inactiveForeground', bg: 'activityBar.background', min: 'secondary' },
  { fg: 'activityBarBadge.foreground', bg: 'activityBarBadge.background', min: 'text' },
  { fg: 'tab.activeForeground', bg: 'tab.activeBackground', min: 'text' },
  { fg: 'tab.inactiveForeground', bg: 'tab.inactiveBackground', min: 'text' },
  { fg: 'tab.hoverForeground', bg: 'tab.hoverBackground', min: 'text' },
  { fg: 'panelTitle.activeForeground', bg: 'panel.background', min: 'text' },
  { fg: 'panelTitle.inactiveForeground', bg: 'panel.background', min: 'text' },
  { fg: 'statusBar.foreground', bg: 'statusBar.background', min: 'text' },
  { fg: 'statusBarItem.remoteForeground', bg: 'statusBarItem.remoteBackground', min: 'text' },
  { fg: 'statusBarItem.errorForeground', bg: 'statusBarItem.errorBackground', min: 'text' },
  { fg: 'statusBarItem.warningForeground', bg: 'statusBarItem.warningBackground', min: 'text' },
  { fg: 'statusBar.debuggingForeground', bg: 'statusBar.debuggingBackground', min: 'text' },
  { fg: 'titleBar.activeForeground', bg: 'titleBar.activeBackground', min: 'text' },
  { fg: 'titleBar.inactiveForeground', bg: 'titleBar.inactiveBackground', min: 'text' },
  { fg: 'commandCenter.foreground', bg: 'commandCenter.background', min: 'text' },
  { fg: 'input.foreground', bg: 'input.background', min: 'text' },
  { fg: 'input.placeholderForeground', bg: 'input.background', min: 'secondary' },
  { fg: 'inputValidation.errorForeground', bg: 'inputValidation.errorBackground', min: 'text' },
  { fg: 'dropdown.foreground', bg: 'dropdown.background', min: 'text' },
  { fg: 'button.foreground', bg: 'button.background', min: 'text' },
  { fg: 'button.foreground', bg: 'button.hoverBackground', min: 'text' },
  { fg: 'button.secondaryForeground', bg: 'button.secondaryBackground', min: 'text' },
  { fg: 'badge.foreground', bg: 'badge.background', min: 'text' },
  { fg: 'notifications.foreground', bg: 'notifications.background', min: 'text' },
  { fg: 'notificationLink.foreground', bg: 'notifications.background', min: 'text' },
  {
    fg: 'notificationCenterHeader.foreground',
    bg: 'notificationCenterHeader.background',
    min: 'text',
  },
  { fg: 'menu.foreground', bg: 'menu.background', min: 'text' },
  { fg: 'menu.selectionForeground', bg: 'menu.selectionBackground', min: 'text' },
  { fg: 'quickInput.foreground', bg: 'quickInput.background', min: 'text' },
  { fg: 'quickInputList.focusForeground', bg: 'quickInputList.focusBackground', min: 'text' },
  { fg: 'pickerGroup.foreground', bg: 'quickInput.background', min: 'text' },
  { fg: 'terminal.foreground', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiRed', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiGreen', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiYellow', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBlue', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiMagenta', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiCyan', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiWhite', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightBlack', bg: 'terminal.background', min: 'secondary' },
  { fg: 'terminal.ansiBrightRed', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightGreen', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightYellow', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightBlue', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightMagenta', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightCyan', bg: 'terminal.background', min: 'text' },
  { fg: 'terminal.ansiBrightWhite', bg: 'terminal.background', min: 'text' },
  { fg: 'agentHub.agentChange.addedBorder', bg: 'editor.background', min: 'secondary' },
  { fg: 'agentHub.agentChange.modifiedBorder', bg: 'editor.background', min: 'secondary' },
  { fg: 'agentHub.agentChange.deletedBorder', bg: 'editor.background', min: 'secondary' },
  { fg: 'agentHub.inlineEdit.border', bg: 'editor.background', min: 'secondary' },
];
