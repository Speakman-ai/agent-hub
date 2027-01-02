import React, { useState } from 'react';
import { Alert, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  billingConnectionSourceFrom,
  useBillingConnection,
  useStripeForm,
} from '@shared/hooks/useBillingConnection';
import {
  BILLING_CONNECTION_POLL_MS,
  BILLING_COPY,
  STRIPE_KEY_LABELS,
  STRIPE_KEY_NAMES,
  STRIPE_KEY_PERMISSIONS,
  STRIPE_MODES,
  STRIPE_MODE_LABELS,
  billingRequestNote,
  connectionBadge,
  connectSteps,
  disconnectConfirm,
  lastCheckNote,
  managedPaymentsNote,
  refusalNote,
  sharedAccountWarning,
  unconfirmedWritesNote,
  type StripeConnectionWire,
  type StripeMode,
} from '@shared/utils/billingConnection';
import { BILLING_EVENTS_COPY } from '@shared/utils/billingEvents';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';
import ProjectBillingPlans from './ProjectBillingPlans';

const source = billingConnectionSourceFrom(api);
type Billing = ReturnType<typeof useBillingConnection>;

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

function Field({
  label,
  value,
  onChange,
  disabled,
  testID,
  secret = true,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  testID: string;
  secret?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.text}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        editable={!disabled}
        secureTextEntry={secret}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel={label}
        testID={testID}
        style={styles.input}
      />
    </View>
  );
}

function Tick({
  label,
  value,
  onChange,
  disabled,
  testID,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
  testID: string;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={styles.tick}
    >
      <Text style={styles.text}>{value ? '☑' : '☐'}</Text>
      <Text style={[styles.text, styles.grow]}>{label}</Text>
    </TouchableOpacity>
  );
}

const Walkthrough = ({ mode, webhookUrl }: { mode: StripeMode; webhookUrl: string | null }) => (
  <View style={styles.field} testID={`billing-steps-${mode}`}>
    {connectSteps(mode, webhookUrl).map((step, i) => (
      <Text key={step} style={styles.text} selectable>
        {i + 1}. {step}
      </Text>
    ))}
    {STRIPE_KEY_NAMES.map((name) => (
      <View key={name} testID={`billing-levels-${name}`}>
        <Text style={styles.title}>{STRIPE_KEY_LABELS[name]}</Text>
        {STRIPE_KEY_PERMISSIONS[name].map((p) => (
          <Text key={p.permission} style={styles.text}>
            {p.permission}: {p.level} ({p.why})
          </Text>
        ))}
      </View>
    ))}
    <Text style={styles.hint}>{BILLING_COPY.permissions}</Text>
  </View>
);

function ConnectForm({
  mode,
  billing,
  onDone,
}: {
  mode: StripeMode;
  billing: Billing;
  onDone: () => void;
}) {
  const form = useStripeForm(mode, billing.refusalOf(mode), billing.connect, onDone);
  const { values: v, set } = form;
  const { locked } = billing;
  return (
    <View style={styles.field} testID={`billing-form-${mode}`}>
      <Field
        label={BILLING_COPY.hubKey}
        value={v.hubKey}
        onChange={(hubKey) => set({ hubKey })}
        disabled={locked}
        testID={`billing-hub-key-${mode}`}
      />
      <Field
        label={BILLING_COPY.appKey}
        value={v.appKey}
        onChange={(appKey) => set({ appKey })}
        disabled={locked}
        testID={`billing-app-key-${mode}`}
      />
      <Field
        label={BILLING_COPY.webhookSecret}
        value={v.webhookSecret}
        onChange={(webhookSecret) => set({ webhookSecret })}
        disabled={locked}
        testID={`billing-webhook-${mode}`}
      />
      {form.asksAccount ? (
        <>
          <Field
            label={BILLING_COPY.accountId}
            value={v.accountId}
            onChange={(accountId) => set({ accountId })}
            disabled={locked}
            testID={`billing-account-${mode}`}
            secret={false}
          />
          <Text style={styles.hint}>{BILLING_COPY.accountIdHint}</Text>
        </>
      ) : null}
      <Tick
        label={BILLING_COPY.levels}
        value={v.levelsConfirmed}
        onChange={(levelsConfirmed) => set({ levelsConfirmed })}
        disabled={locked}
        testID={`billing-levelsConfirmed-${mode}`}
      />
      <Tick
        label={mode === 'live' ? BILLING_COPY.managedLive : BILLING_COPY.managedSandbox}
        value={v.managedPayments}
        onChange={(managedPayments) => set({ managedPayments })}
        disabled={locked}
        testID={`billing-managedPayments-${mode}`}
      />
      <View style={styles.actions}>
        <Button
          primary
          label={billing.busy ? BILLING_COPY.working : BILLING_COPY.submit}
          testID={`billing-submit-${mode}`}
          disabled={locked || !form.ready}
          onPress={() => void form.submit()}
        />
        {form.confirmShared ? (
          <Button
            label={BILLING_COPY.shareConfirm}
            testID={`billing-share-${mode}`}
            disabled={locked}
            onPress={() => void form.confirmShared?.()}
          />
        ) : null}
        <Button label={BILLING_COPY.cancel} testID={`billing-cancel-${mode}`} onPress={onDone} />
      </View>
    </View>
  );
}

function WebhookSecret({ c, billing }: { c: StripeConnectionWire; billing: Billing }) {
  const [secret, setSecret] = useState('');
  const save = async () => {
    if (await billing.saveWebhook(c.mode, secret)) setSecret('');
  };
  return (
    <View style={styles.field}>
      <Text style={styles.text}>
        {c.hasWebhookSecret ? BILLING_COPY.webhookStored : BILLING_COPY.webhookMissing}
      </Text>
      <Field
        label={BILLING_COPY.webhookSecret}
        value={secret}
        onChange={setSecret}
        disabled={billing.locked}
        testID={`billing-webhook-only-${c.mode}`}
      />
      <Button
        label={BILLING_COPY.saveWebhook}
        testID={`billing-webhook-save-${c.mode}`}
        disabled={billing.locked || !secret.trim()}
        onPress={() => void save()}
      />
    </View>
  );
}

function Mode({
  mode,
  billing,
  webhookUrl,
}: {
  mode: StripeMode;
  billing: Billing;
  webhookUrl: string | null;
}) {
  const [entering, setEntering] = useState(false);
  const c = billing.data![mode];
  const { locked } = billing;
  const problem = billing.problemOf(mode);
  const badge = connectionBadge(c);
  const writes = c && unconfirmedWritesNote(c);
  const askToDisconnect = () => {
    const confirm = disconnectConfirm(mode);
    Alert.alert(confirm.title, confirm.message, [
      { text: BILLING_COPY.cancel, style: 'cancel' },
      {
        text: confirm.action,
        style: 'destructive',
        onPress: () => void billing.disconnect(mode),
      },
    ]);
  };
  return (
    <View style={styles.item} testID={`billing-${mode}`}>
      <View style={styles.row}>
        <Text style={styles.title}>{STRIPE_MODE_LABELS[mode]}</Text>
        <Text
          style={{ none: styles.hint, ok: styles.good, error: styles.problem }[badge.tone]}
          testID={`billing-state-${mode}`}
        >
          {badge.label}
        </Text>
      </View>
      <Text style={styles.hint}>
        {mode === 'live' ? BILLING_COPY.liveHint : BILLING_COPY.sandboxHint}
      </Text>
      {c ? (
        <>
          <Text style={styles.text} selectable>
            {c.accountId}, {STRIPE_KEY_LABELS.hub} ending in {c.hubKeyLast4},{' '}
            {STRIPE_KEY_LABELS.app} ending in {c.appKeyLast4}
          </Text>
          {[...c.problems, ...c.refusals.map(refusalNote)].map((p) => (
            <Text key={p} style={styles.problem}>
              {p}
            </Text>
          ))}
          <Text
            style={
              c.managedPayments.state === 'off' && mode === 'live' ? styles.problem : styles.text
            }
          >
            {BILLING_COPY.managedPayments}: {managedPaymentsNote(c.managedPayments, c.refusals)}
          </Text>
          <Text style={styles.text}>
            {BILLING_COPY.lastCheck}: {lastCheckNote(c.lastCheck)}
          </Text>
          {c.appHasKey === false ? (
            <Text style={styles.warn}>{BILLING_COPY.appWithoutKey}</Text>
          ) : null}
          {writes ? (
            <Text style={styles.warn} testID={`billing-writes-${mode}`}>
              {writes}
            </Text>
          ) : null}
          {c.sharedWith.length ? (
            <Text style={styles.warn}>{sharedAccountWarning(c.sharedWith)}</Text>
          ) : null}
          <WebhookSecret c={c} billing={billing} />
        </>
      ) : null}
      {!c || entering ? <Walkthrough mode={mode} webhookUrl={webhookUrl} /> : null}
      {entering ? (
        <>
          {c ? <Text style={styles.warn}>{BILLING_COPY.replaceHint}</Text> : null}
          <ConnectForm mode={mode} billing={billing} onDone={() => setEntering(false)} />
        </>
      ) : (
        <View style={styles.actions}>
          <Button
            primary={!c}
            label={c ? BILLING_COPY.replace : BILLING_COPY.connect}
            testID={`billing-connect-${mode}`}
            disabled={locked}
            onPress={() => setEntering(true)}
          />
          {c ? (
            <Button
              label={BILLING_COPY.disconnect}
              testID={`billing-disconnect-${mode}`}
              disabled={locked}
              onPress={askToDisconnect}
            />
          ) : null}
        </View>
      )}
      {problem ? (
        <Text style={styles.problem} testID={`billing-problem-${mode}`}>
          {problem}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The Stripe account of the app, live and sandbox, as in the web settings. Renders nothing
 * for a project created without the self-running option.
 */
export default function ProjectBillingSettings({
  project,
  revision,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const billing = useBillingConnection(source, project, revision);
  useVisibleIntervalRefresh(billing.reload, BILLING_CONNECTION_POLL_MS, {
    enabled: !!project.autonomy,
  });
  if (!project.autonomy) return null;
  const { data } = billing;
  const note = data && billingRequestNote(data.request);
  const problem = billing.problemOf(null);
  return (
    <View style={styles.section} testID="project-billing">
      <Text style={styles.heading}>{BILLING_COPY.title}</Text>
      <Text style={styles.hint}>{BILLING_COPY.intro}</Text>
      <Text style={styles.hint} testID="billing-escalations">
        {BILLING_EVENTS_COPY.escalations}
      </Text>
      {!data && !billing.failed ? <Text style={styles.hint}>{BILLING_COPY.loading}</Text> : null}
      {!data && billing.failed ? (
        <>
          <Text style={styles.problem}>{BILLING_COPY.loadFailed}</Text>
          <Button
            label={BILLING_COPY.retry}
            testID="billing-reload"
            onPress={() => void billing.reload()}
          />
        </>
      ) : null}
      {data && !data.canChange ? (
        <Text style={styles.warn} testID="billing-read-only">
          {BILLING_COPY.readOnly}
        </Text>
      ) : null}
      {note ? (
        <Text style={styles.warn} testID="billing-request">
          {note}
        </Text>
      ) : null}
      {data
        ? STRIPE_MODES.map((mode) => (
            <Mode key={mode} mode={mode} billing={billing} webhookUrl={data.webhookUrl} />
          ))
        : null}
      {data?.live || data?.sandbox ? (
        <Button
          label={BILLING_COPY.check}
          testID="billing-check"
          disabled={billing.locked}
          onPress={() => void billing.check()}
        />
      ) : null}
      {problem ? <Text style={styles.problem}>{problem}</Text> : null}
      {data ? (
        <ProjectBillingPlans project={project} revision={data} onChanged={billing.reload} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginTop: 16,
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  heading: { fontSize: 16, fontWeight: '600', color: colors.white },
  item: { gap: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  field: { gap: 6 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  tick: { flexDirection: 'row', gap: 8, paddingVertical: 4 },
  grow: { flex: 1 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  title: { fontSize: 14, color: colors.gray200, flexShrink: 1 },
  text: { fontSize: 12, color: colors.gray300 },
  hint: { fontSize: 12, color: colors.gray500 },
  good: { fontSize: 12, color: colors.emerald400 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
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
