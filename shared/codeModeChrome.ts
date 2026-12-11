/** Shared chrome for the client Code view and the static Electron shell.
 * Kept behind an explicit class so the browser client's normal layout is unchanged.
 * Native context menus and title tooltips retain the operating system's styling.
 */
import { designTokenCss } from './designTokens.js';

export function codeModeChromeCss(includeTokens = true): string {
  return `${includeTokens ? designTokenCss().replace(':root', '.code-view-surface') : ''}
.code-view-surface {
  color: var(--ah-color-fg);
  background: var(--ah-color-canvas);
  font: var(--ah-font-size-ui) / 1.5 var(--ah-font-sans);
}
.code-view-surface :focus-visible {
  outline: var(--ah-divider-width) solid var(--ah-color-accent);
  outline-offset: -1px;
}
/* Text fields show focus with their caret and keep their own border, as the composer does. */
.code-view-surface :is(textarea, input, [contenteditable='true']):focus-visible {
  outline: none;
}
.code-view-surface ::-webkit-scrollbar {
  width: var(--ah-space-1_5);
  height: var(--ah-space-1_5);
}
.code-view-surface ::-webkit-scrollbar-track,
.code-view-surface ::-webkit-scrollbar-corner {
  background: transparent;
}
.code-view-surface ::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--ah-color-border) 60%, transparent);
  border-radius: var(--ah-radius-base);
}
.code-view-surface ::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--ah-palette-gray-600) 80%, transparent);
}
.code-view-surface .code-pane-tabs {
  height: var(--ah-tab-strip-height);
  background: var(--ah-color-subtle);
  box-shadow: inset 0 -1px var(--ah-color-border-muted);
}
.code-view-surface .code-pane-tab {
  height: 100%;
  border: 0;
  border-radius: 0;
  padding: 0 var(--ah-space-3);
  background: transparent;
  color: var(--ah-color-muted);
  font-size: var(--ah-font-size-ui);
}
.code-view-surface .code-pane-tab:hover {
  color: var(--ah-color-fg);
  background: var(--ah-color-overlay);
}
.code-view-surface .code-pane-tab[aria-selected='true'],
.code-view-surface .code-pane-tab[aria-pressed='true'] {
  color: var(--ah-color-fg);
  background: var(--ah-color-subtle);
  box-shadow: inset 0 calc(-1 * var(--ah-space-0_5)) var(--ah-color-accent);
}
.code-view-surface:is([role='menu'], [role='tooltip']),
.code-view-surface :is([role='menu'], [role='tooltip']) {
  color: var(--ah-color-fg);
  background: var(--ah-color-subtle);
  border: var(--ah-divider-width) solid var(--ah-color-border);
  border-radius: var(--ah-radius-lg);
  font-size: var(--ah-font-size-ui);
}
.code-view-surface [role='menuitem'] {
  border-radius: var(--ah-radius-md);
}
.code-view-surface [role='menuitem']:hover {
  background: var(--ah-color-overlay);
}
.code-view-surface .code-pane-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--ah-space-3);
  padding: var(--ah-space-6);
  color: var(--ah-color-muted);
  background: var(--ah-color-canvas);
  font-size: var(--ah-font-size-ui);
  text-align: center;
  overflow-wrap: anywhere;
}
.code-view-surface .code-pane-state > :is(h1, h2, p) {
  margin: 0;
  font-size: inherit;
}
.code-view-surface .code-pane-state > :is(h1, h2, p:first-of-type) {
  color: var(--ah-color-fg);
}
.code-view-surface .code-pane-state[data-state='error'] > :is(h1, h2, p:first-of-type),
.code-view-surface .code-pane-state[data-state='offline'] > :is(h1, h2, p:first-of-type) {
  color: var(--ah-color-danger);
}
.code-view-surface .code-pane-spinner {
  border-color: var(--ah-color-border);
  border-top-color: var(--ah-color-accent);
}
.code-view-surface .code-pane-state > svg {
  width: var(--ah-space-6);
  height: var(--ah-space-6);
  margin: 0;
}
.code-view-surface .code-pane-action,
.code-view-surface .code-pane-state button {
  border: var(--ah-divider-width) solid var(--ah-color-border);
  border-radius: var(--ah-radius-md);
  background: var(--ah-color-subtle);
  color: var(--ah-color-fg);
  padding: var(--ah-space-1) var(--ah-space-2_5);
  font: inherit;
  cursor: pointer;
}
.code-view-surface .code-pane-action:hover,
.code-view-surface .code-pane-state button:hover {
  background: var(--ah-color-overlay);
}
/* The rail already owns the hairline; its resize target stays wide and transparent. */
.code-view-rail [data-testid='sidebar-resize-handle'] {
  background: transparent;
  outline: none;
}
.code-view-rail [data-testid='sidebar-resize-handle'] > svg {
  display: none;
}
.code-view-rail [data-testid='sidebar-resize-handle']::after {
  content: '';
  position: absolute;
  inset: 0 0 0 auto;
  width: var(--ah-divider-width);
  background: var(--ah-color-border-muted);
}
.code-view-rail [data-testid='sidebar-resize-handle']:is(:hover, :focus-visible, [data-dragging='true'])::after {
  background: var(--ah-color-accent);
}
.code-view-surface .code-pane-divider {
  background: var(--ah-color-border-muted);
}
.code-view-surface .code-pane-divider:is(:hover, :focus-visible, [data-dragging='true'], .dragging) {
  background: var(--ah-color-accent);
  outline: none;
}
`;
}
