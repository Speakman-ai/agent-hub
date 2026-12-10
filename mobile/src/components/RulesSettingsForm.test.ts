import { describe, expect, it } from 'vitest';
import { PERSONAL_RULE_MAX_BODY_BYTES, type PersonalRule } from '@shared/utils/projectRules';
import {
  EMPTY_RULE_FORM,
  canSaveRuleForm,
  ruleFormCreateInput,
  ruleFormFields,
  ruleFormFor,
  ruleFormMode,
  ruleFormSize,
} from './RulesSettingsForm';

const form = (extra = {}) => ({ ...EMPTY_RULE_FORM, name: 'x', body: 'text', ...extra });

describe('ruleFormMode', () => {
  it('derives the mode in Cursor order: always, globs, description, manual', () => {
    expect(ruleFormMode(form({ alwaysApply: true, globs: '*.ts' }))).toBe('always');
    expect(ruleFormMode(form({ globs: '*.ts', description: 'd' }))).toBe('auto');
    expect(ruleFormMode(form({ globs: '   ', description: 'd' }))).toBe('agent');
    expect(ruleFormMode(form({ description: '  ' }))).toBe('manual');
  });
});

describe('size cap', () => {
  it('measures UTF-8 bytes and refuses to save over 32 KB', () => {
    expect(ruleFormSize(form({ body: 'é' })).bytes).toBe(2);
    const atCap = form({ body: 'a'.repeat(PERSONAL_RULE_MAX_BODY_BYTES) });
    expect(ruleFormSize(atCap).overCap).toBe(false);
    expect(canSaveRuleForm(atCap, false)).toBe(true);
    const over = form({ body: 'a'.repeat(PERSONAL_RULE_MAX_BODY_BYTES + 1) });
    expect(ruleFormSize(over).overCap).toBe(true);
    expect(canSaveRuleForm(over, false)).toBe(false);
  });

  it('needs a name and text, and no save in flight', () => {
    expect(canSaveRuleForm(form({ name: ' ' }), false)).toBe(false);
    expect(canSaveRuleForm(form({ body: '\n' }), false)).toBe(false);
    expect(canSaveRuleForm(form(), true)).toBe(false);
  });
});

describe('scope', () => {
  it('sends this project or null for all projects on create', () => {
    expect(ruleFormCreateInput(form({ scope: 'project' }), 'p1').projectId).toBe('p1');
    expect(ruleFormCreateInput(form({ scope: 'all' }), 'p1').projectId).toBeNull();
  });

  it('never sends a scope on update and trims name and empty description', () => {
    const fields = ruleFormFields(form({ name: ' n ', description: '  ', globs: 'a, b' }));
    expect(fields).toEqual({
      name: 'n',
      description: null,
      globs: 'a, b',
      alwaysApply: false,
      body: 'text',
    });
    expect('projectId' in fields).toBe(false);
  });

  it('reads an existing rule back into the form', () => {
    const rule: PersonalRule = {
      id: 'r1',
      projectId: null,
      name: 'n',
      description: null,
      globs: ['a', 'b'],
      alwaysApply: true,
      mode: 'always',
      body: 'b',
      enabled: true,
      createdAt: '',
      updatedAt: '',
    };
    expect(ruleFormFor(rule)).toEqual({
      id: 'r1',
      name: 'n',
      scope: 'all',
      description: '',
      globs: 'a, b',
      alwaysApply: true,
      body: 'b',
    });
  });
});
