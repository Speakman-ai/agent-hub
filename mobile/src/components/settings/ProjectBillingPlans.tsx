import React, { useState } from 'react';
import { Alert, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  billingPlansSourceFrom,
  useBillingPlans,
  usePlanForm,
  type BillingPlansState,
} from '@shared/hooks/useBillingPlans';
import { BILLING_CONNECTION_POLL_MS } from '@shared/utils/billingConnection';
import {
  PLANS_COPY,
  PLAN_BILLING_LABELS,
  PLAN_CHANGE_STATE_LABELS,
  PLAN_CURRENCY_IDS,
  PLAN_FORM_FIELDS,
  PLAN_TAX_CODES,
  PLAN_TAX_CODE_IDS,
  billingChoices,
  changeNote,
  isOpenChange,
  planLines,
  planPriceText,
  type PlanForm,
  type PlanWire,
} from '@shared/utils/billingPlans';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = billingPlansSourceFrom(api);

function Button({
  label,
  testID,
  disabled = false,
  primary = false,
  onPress,
}: {
  label: string;
  testID: string;
  disabled?: boolean;
  primary?: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary && styles.primary, disabled && styles.off]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

function Editor({
  plan,
  plans,
  onDone,
}: {
  plan: PlanWire | null;
  plans: BillingPlansState;
  onDone: () => void;
}) {
  const { form, wrong, set, submit } = usePlanForm(plan, plans.change, onDone);
  const { locked } = plans;
  const id = plan?.id ?? 'new';
  const paid = form.billing !== 'free';
  const text = (field: keyof PlanForm, label: string) => (
    <View key={field} style={styles.field}>
      <Text style={styles.text}>{label}</Text>
      <TextInput
        value={form[field]}
        onChangeText={(value) => set({ [field]: value })}
        editable={!locked}
        autoCorrect={false}
        accessibilityLabel={label}
        testID={`plan-${field}-${id}`}
        style={styles.input}
      />
    </View>
  );
  const choose = <T extends string>(
    field: keyof PlanForm,
    label: string,
    options: ReadonlyArray<readonly [T, string]>,
  ) => (
    <View style={styles.field} accessibilityRole="radiogroup" accessibilityLabel={label}>
      <Text style={styles.text}>{label}</Text>
      <View style={styles.actions}>
        {options.map(([value, name]) => {
          const on = form[field] === value;
          return (
            <TouchableOpacity
              key={value}
              testID={`plan-${field}-${id}-${value}`}
              accessibilityRole="radio"
              accessibilityLabel={name}
              accessibilityState={{ checked: on, disabled: locked }}
              disabled={locked}
              onPress={() => set({ [field]: value })}
              style={[styles.choice, on && styles.chosen]}
            >
              <Text style={styles.text}>{name}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
  const fields = (limit: boolean) =>
    PLAN_FORM_FIELDS.filter((f) => f.limit === limit).map((f) => text(f.field, f.label));
  return (
    <View style={styles.field} testID={`plan-form-${id}`}>
      {text('name', PLANS_COPY.name)}
      {choose(
        'billing',
        PLANS_COPY.billing,
        billingChoices(plan).map((b) => [b, PLAN_BILLING_LABELS[b]] as const),
      )}
      {paid ? (
        <>
          {fields(false)}
          {choose(
            'currency',
            PLANS_COPY.currency,
            PLAN_CURRENCY_IDS.map((c) => [c, c.toUpperCase()] as const),
          )}
          {choose(
            'taxCode',
            PLANS_COPY.taxCode,
            PLAN_TAX_CODE_IDS.map((c) => [c, PLAN_TAX_CODES[c]] as const),
          )}
          <Text style={styles.title}>{PLANS_COPY.limits}</Text>
          <Text style={styles.hint}>{PLANS_COPY.limitsHint}</Text>
          {fields(true)}
        </>
      ) : null}
      {text('reason', PLANS_COPY.reason)}
      {(wrong ?? plans.problem) ? (
        <Text style={styles.problem} testID={`plan-problem-${id}`}>
          {wrong ?? plans.problem}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Button
          primary
          label={plans.busy ? PLANS_COPY.saving : PLANS_COPY.save}
          testID={`plan-save-${id}`}
          disabled={locked || !form.name.trim()}
          onPress={() => void submit()}
        />
        <Button label={PLANS_COPY.cancel} testID={`plan-cancel-${id}`} onPress={onDone} />
      </View>
    </View>
  );
}

/** What the app sells, as in the web settings. */
export default function ProjectBillingPlans({
  project,
  revision,
  onChanged,
}: {
  project: { id: string; autonomy?: unknown };
  /** How the Stripe account stands. What can be sold depends on it, so a new one loads again. */
  revision?: unknown;
  /** After every try to change a plan, which can show what the Hub key lacks. */
  onChanged: () => unknown;
}) {
  const plans = useBillingPlans(source, project, revision, onChanged);
  /** `new`, or the plan that is edited. */
  const [open, setOpen] = useState<string | null>(null);
  useVisibleIntervalRefresh(plans.reload, BILLING_CONNECTION_POLL_MS, {
    enabled: !!project.autonomy,
  });
  if (!project.autonomy) return null;
  const { data } = plans;
  const askToArchive = (planId: string) =>
    Alert.alert(PLANS_COPY.archiveTitle, PLANS_COPY.archiveText, [
      { text: PLANS_COPY.cancel, style: 'cancel' },
      {
        text: PLANS_COPY.archive,
        style: 'destructive',
        onPress: () => void plans.change({ action: 'archive', planId }),
      },
    ]);
  return (
    <View style={styles.section} testID="project-plans">
      <Text style={styles.title}>{PLANS_COPY.title}</Text>
      <Text style={styles.hint}>{PLANS_COPY.intro}</Text>
      {!data && !plans.failed ? <Text style={styles.hint}>{PLANS_COPY.loading}</Text> : null}
      {!data && plans.failed ? (
        <>
          <Text style={styles.problem}>{PLANS_COPY.loadFailed}</Text>
          <Button
            label={PLANS_COPY.retry}
            testID="plans-reload"
            onPress={() => void plans.reload()}
          />
        </>
      ) : null}
      {data ? (
        <>
          {data.mode !== 'live' ? (
            <Text style={styles.warn}>
              {data.mode === null ? PLANS_COPY.noAccount : PLANS_COPY.sandboxOnly}
            </Text>
          ) : null}
          <Text style={styles.text}>
            {data.plans.length === 0 ? PLANS_COPY.none : PLANS_COPY.newSubscribers}
          </Text>
          {data.plans.map((plan) => (
            <View key={plan.id} style={styles.plan} testID={`plan-${plan.id}`}>
              <Text style={styles.title}>
                {plan.values.name} {planPriceText(plan.values)}
              </Text>
              {planLines(plan, data.app).map((line) => (
                <Text key={line} style={styles.text}>
                  {line}
                </Text>
              ))}
              {open === plan.id ? (
                <Editor plan={plan} plans={plans} onDone={() => setOpen(null)} />
              ) : (
                <View style={styles.actions}>
                  <Button
                    label={PLANS_COPY.edit}
                    testID={`plan-edit-${plan.id}`}
                    disabled={plans.locked}
                    onPress={() => setOpen(plan.id)}
                  />
                  <Button
                    label={PLANS_COPY.archive}
                    testID={`plan-archive-${plan.id}`}
                    disabled={plans.locked}
                    onPress={() => askToArchive(plan.id)}
                  />
                </View>
              )}
            </View>
          ))}
          {open === 'new' ? (
            <Editor plan={null} plans={plans} onDone={() => setOpen(null)} />
          ) : (
            <Button
              primary
              label={PLANS_COPY.add}
              testID="plan-add"
              disabled={plans.locked}
              onPress={() => setOpen('new')}
            />
          )}
          {plans.problem && open === null ? (
            <Text style={styles.problem} testID="plans-problem">
              {plans.problem}
            </Text>
          ) : null}
          {data.changes.length > 0 ? <Text style={styles.title}>{PLANS_COPY.changes}</Text> : null}
          {data.changes.map((c) => (
            <View key={c.id} style={styles.field} testID={`plan-change-${c.id}`}>
              <Text style={isOpenChange(c.state) ? styles.warn : styles.text}>
                {PLAN_CHANGE_STATE_LABELS[c.state]}: {c.text}
              </Text>
              <Text style={styles.hint}>{changeNote(c)}</Text>
              {isOpenChange(c.state) ? (
                <Button
                  label={PLANS_COPY.withdraw}
                  testID={`plan-withdraw-${c.id}`}
                  disabled={plans.locked}
                  onPress={() => void plans.change({ action: 'withdraw', changeId: c.id })}
                />
              ) : null}
            </View>
          ))}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  plan: { gap: 6, padding: 10, borderWidth: 1, borderColor: colors.gray800, borderRadius: 8 },
  field: { gap: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  title: { fontSize: 14, color: colors.gray200 },
  text: { fontSize: 12, color: colors.gray300 },
  hint: { fontSize: 12, color: colors.gray500 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
  choice: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
  },
  chosen: { borderColor: colors.blue600 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: colors.white,
  },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
  primary: { backgroundColor: colors.blue600 },
  off: { opacity: 0.5 },
  buttonText: { fontSize: 13, color: colors.white },
});
