import {
  PERSONAL_RULE_MAX_BODY_BYTES,
  deriveRuleMode,
  utf8Bytes,
  type PersonalRule,
  type PersonalRuleInput,
  type ProjectRuleMode,
} from '@shared/utils/projectRules';

/** The personal rule editor's fields; `id` is null for a new rule. */
export interface RuleFormState {
  id: string | null;
  name: string;
  scope: 'project' | 'all';
  description: string;
  /** Comma separated, as typed; the server splits it. */
  globs: string;
  alwaysApply: boolean;
  body: string;
}

export const EMPTY_RULE_FORM: RuleFormState = {
  id: null,
  name: '',
  scope: 'project',
  description: '',
  globs: '',
  alwaysApply: false,
  body: '',
};

/** The mode the form's fields give the rule, shown while editing. */
export function ruleFormMode(form: RuleFormState): ProjectRuleMode {
  return deriveRuleMode({
    alwaysApply: form.alwaysApply,
    globs: form.globs.trim() ? [form.globs] : [],
    description: form.description,
  });
}

/** Body size against the personal rule cap. */
export function ruleFormSize(form: RuleFormState): { bytes: number; overCap: boolean } {
  const bytes = utf8Bytes(form.body);
  return { bytes, overCap: bytes > PERSONAL_RULE_MAX_BODY_BYTES };
}

export function canSaveRuleForm(form: RuleFormState, saving: boolean): boolean {
  return !saving && !ruleFormSize(form).overCap && !!form.name.trim() && !!form.body.trim();
}

/** The form for editing an existing rule. */
export function ruleFormFor(rule: PersonalRule): RuleFormState {
  return {
    id: rule.id,
    name: rule.name,
    scope: rule.projectId === null ? 'all' : 'project',
    description: rule.description ?? '',
    globs: rule.globs.join(', '),
    alwaysApply: rule.alwaysApply,
    body: rule.body,
  };
}

/** Fields an update sends; a rule never moves between scopes. */
export function ruleFormFields(form: RuleFormState): Omit<PersonalRuleInput, 'projectId'> {
  return {
    name: form.name.trim(),
    description: form.description.trim() || null,
    globs: form.globs,
    alwaysApply: form.alwaysApply,
    body: form.body,
  };
}

/** Create body: the update fields plus the scope as a project id, null for all projects. */
export function ruleFormCreateInput(form: RuleFormState, projectId: string): PersonalRuleInput {
  return {
    ...ruleFormFields(form),
    projectId: form.scope === 'project' ? projectId : null,
  };
}
