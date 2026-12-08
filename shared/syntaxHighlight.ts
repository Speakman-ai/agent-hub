/**
 * How each syntax role in the design tokens reaches the two highlighters
 * Agent Hub shows code in: TextMate scopes for the editor theme and
 * highlight.js classes for chat code blocks. Keeping both maps here, side by
 * side, is what makes the same code look the same in the editor and in chat.
 *
 * Plain data and string building only, like designTokens.ts.
 */
import { syntax, type SyntaxRole } from './designTokens.js';

export type FontStyle = 'italic' | 'bold';

export interface SyntaxRule {
  /** TextMate scopes for the editor theme's tokenColors. */
  scopes: string[];
  /** highlight.js (v11) class selectors, without the leading dot. */
  hljs: string[];
  fontStyle?: FontStyle;
}

export const SYNTAX_RULES: Record<Exclude<SyntaxRole, 'plain'>, SyntaxRule> = {
  comment: {
    scopes: ['comment', 'punctuation.definition.comment', 'string.comment'],
    hljs: ['hljs-comment', 'hljs-quote', 'hljs-formula'],
    fontStyle: 'italic',
  },
  keyword: {
    scopes: [
      'keyword',
      'keyword.control',
      'storage',
      'storage.type',
      'storage.modifier',
      'variable.language',
    ],
    hljs: ['hljs-keyword', 'hljs-template-tag', 'hljs-variable.language_'],
  },
  operator: {
    scopes: ['keyword.operator', 'storage.type.function.arrow'],
    hljs: ['hljs-operator'],
  },
  string: {
    scopes: ['string', 'punctuation.definition.string', 'markup.inline.raw', 'markup.raw'],
    hljs: ['hljs-string', 'hljs-code'],
  },
  regexp: {
    scopes: ['string.regexp'],
    hljs: ['hljs-regexp'],
  },
  escape: {
    scopes: [
      'constant.character.escape',
      'punctuation.definition.template-expression',
      'punctuation.section.embedded',
    ],
    hljs: ['hljs-char.escape_'],
  },
  number: {
    scopes: ['constant.numeric'],
    hljs: ['hljs-number'],
  },
  constant: {
    scopes: [
      'constant.language',
      'constant.other',
      'support.constant',
      'variable.other.enummember',
      'constant.character',
    ],
    hljs: ['hljs-literal', 'hljs-symbol', 'hljs-bullet', 'hljs-variable.constant_'],
  },
  function: {
    scopes: ['entity.name.function', 'support.function', 'meta.function-call.generic'],
    hljs: ['hljs-title', 'hljs-title.function_', 'hljs-title.function_.invoke__'],
  },
  type: {
    scopes: [
      'entity.name.type',
      'entity.name.class',
      'entity.name.namespace',
      'entity.other.inherited-class',
      'support.type',
      'support.class',
    ],
    hljs: ['hljs-type', 'hljs-built_in', 'hljs-title.class_', 'hljs-title.class_.inherited__'],
  },
  variable: {
    scopes: ['variable', 'variable.other.readwrite', 'variable.other.constant'],
    hljs: ['hljs-variable', 'hljs-template-variable', 'hljs-subst'],
  },
  property: {
    scopes: [
      'variable.other.property',
      'variable.other.object.property',
      'support.variable.property',
    ],
    hljs: ['hljs-property'],
  },
  parameter: {
    scopes: ['variable.parameter'],
    hljs: ['hljs-params'],
  },
  tag: {
    scopes: ['entity.name.tag'],
    hljs: ['hljs-name', 'hljs-selector-tag'],
  },
  attribute: {
    scopes: [
      'entity.other.attribute-name',
      'support.type.property-name',
      'meta.object-literal.key',
    ],
    hljs: [
      'hljs-attr',
      'hljs-attribute',
      'hljs-selector-attr',
      'hljs-selector-class',
      'hljs-selector-id',
      'hljs-selector-pseudo',
    ],
  },
  meta: {
    scopes: [
      'meta.decorator',
      'punctuation.decorator',
      'entity.name.function.decorator',
      'meta.preprocessor',
      'storage.type.annotation',
      'comment.block.documentation storage.type.class',
    ],
    hljs: ['hljs-meta', 'hljs-doctag'],
  },
  punctuation: {
    scopes: ['punctuation', 'meta.brace', 'punctuation.definition.tag'],
    hljs: ['hljs-punctuation', 'hljs-tag'],
  },
  heading: {
    scopes: ['markup.heading', 'entity.name.section'],
    hljs: ['hljs-section'],
    fontStyle: 'bold',
  },
  link: {
    scopes: ['markup.underline.link', 'string.other.link'],
    hljs: ['hljs-link'],
  },
  inserted: {
    scopes: ['markup.inserted', 'meta.diff.header.to-file'],
    hljs: ['hljs-addition'],
  },
  deleted: {
    scopes: ['markup.deleted', 'meta.diff.header.from-file'],
    hljs: ['hljs-deletion'],
  },
};

/** Emphasis in Markdown and similar: style only, no color. */
export const STYLE_ONLY_RULES: Array<{ scopes: string[]; hljs: string[]; fontStyle: FontStyle }> = [
  { scopes: ['markup.italic'], hljs: ['hljs-emphasis'], fontStyle: 'italic' },
  { scopes: ['markup.bold'], hljs: ['hljs-strong'], fontStyle: 'bold' },
];

export interface TextMateRule {
  name: string;
  scope: string[];
  settings: { foreground?: string; fontStyle?: string };
}

/** The editor theme's tokenColors. */
export function textMateTokenColors(): TextMateRule[] {
  const rules: TextMateRule[] = [];
  for (const [role, rule] of Object.entries(SYNTAX_RULES) as Array<[SyntaxRole, SyntaxRule]>) {
    rules.push({
      name: role,
      scope: rule.scopes,
      settings: {
        foreground: syntax[role],
        ...(rule.fontStyle ? { fontStyle: rule.fontStyle } : {}),
      },
    });
  }
  for (const rule of STYLE_ONLY_RULES) {
    rules.push({
      name: rule.fontStyle,
      scope: rule.scopes,
      settings: { fontStyle: rule.fontStyle },
    });
  }
  return rules;
}

const FONT_CSS: Record<FontStyle, string> = {
  italic: 'font-style: italic;',
  bold: 'font-weight: 600;',
};

/**
 * The stylesheet for chat code blocks highlighted by highlight.js, colored
 * from the syntax tokens.
 */
export function highlightJsCss(header: string): string {
  const out: string[] = [header, ''];
  out.push('.hljs {', `  color: ${syntax.plain};`, '}', '');
  out.push('pre code.hljs {', '  display: block;', '  overflow-x: auto;', '}', '');
  for (const [role, rule] of Object.entries(SYNTAX_RULES) as Array<[SyntaxRole, SyntaxRule]>) {
    out.push(`${rule.hljs.map((c) => `.${c}`).join(',\n')} {`);
    out.push(`  color: ${syntax[role]};`);
    if (rule.fontStyle) out.push(`  ${FONT_CSS[rule.fontStyle]}`);
    out.push('}', '');
  }
  for (const rule of STYLE_ONLY_RULES) {
    out.push(
      `${rule.hljs.map((c) => `.${c}`).join(',\n')} {`,
      `  ${FONT_CSS[rule.fontStyle]}`,
      '}',
      '',
    );
  }
  return out.join('\n');
}

/**
 * The same highlight.js colors limited to `scope`, for a component that ships
 * its own highlight.js theme (the web diff viewer) so it matches chat and the
 * editor. `scope` is a selector; untokenized code inside it gets the plain color.
 */
export function scopedHighlightJsCss(scope: string): string {
  const out: string[] = [`${scope} {`, `  color: ${syntax.plain};`, '}'];
  const block = (classes: string[], body: string[]) => {
    out.push(`${classes.map((c) => `${scope} .${c}`).join(',\n')} {`, ...body, '}');
  };
  for (const [role, rule] of Object.entries(SYNTAX_RULES) as Array<[SyntaxRole, SyntaxRule]>) {
    block(rule.hljs, [
      `  color: ${syntax[role]};`,
      ...(rule.fontStyle ? [`  ${FONT_CSS[rule.fontStyle]}`] : []),
    ]);
  }
  for (const rule of STYLE_ONLY_RULES) block(rule.hljs, [`  ${FONT_CSS[rule.fontStyle]}`]);
  return out.join('\n');
}
