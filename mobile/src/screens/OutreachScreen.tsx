import React, { useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useOutreach, type OutreachView } from '@shared/hooks/useOutreach';
import {
  OUTREACH_COPY,
  OUTREACH_DECLINE_REASON_MAX,
  type OutreachDraftWire,
  type OutreachWire,
} from '@shared/utils/outreach';
import {
  ANSWERED_SHOWN,
  OUTREACH_VIEW_COPY as COPY,
  approveAllQuestion,
  approveAllResult,
  broughtText,
  copyText,
  dayOf,
  draftActions,
  draftDetail,
  draftGroups,
  draftStateLabel,
  formRows,
  hasAddedLines,
  hasOutreach,
  isAnswered,
  isSent,
  lapseText,
  limitOf,
  needsPerson,
  recipientsText,
  runText,
  shownText,
  targetLink,
  targetName,
  unaskedText,
  waitingTitle,
  webLink,
  whatNow,
  withValue,
  type DraftGroup,
} from '@shared/utils/outreachView';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { useOutreachRevision } from '../hooks/useOutreachRevision';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { copyToClipboard } from '../utils/clipboard';

function Button({
  label,
  onPress,
  primary = false,
  disabled = false,
  testID,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  testID?: string;
}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary && styles.primary, disabled && styles.off]}
      testID={testID}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

function Link({ href, label, testID }: { href: string; label: string; testID?: string }) {
  return (
    <TouchableOpacity
      accessibilityRole="link"
      onPress={() => void Linking.openURL(href).catch(() => {})}
      testID={testID}
    >
      <Text style={styles.link}>{label}</Text>
    </TouchableOpacity>
  );
}

function Part({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={styles.part}>
      <Text style={styles.hint}>{label}</Text>
      {typeof children === 'string' ? <Text style={styles.text}>{children}</Text> : children}
    </View>
  );
}

const Problem = ({ text }: { text: string }) => (
  <Text style={styles.problem} accessibilityRole="alert" testID="outreach-problem">
    {text}
  </Text>
);

function Field({
  label,
  value,
  onChange,
  disabled,
  lines = 1,
  ...input
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  lines?: number;
  maxLength?: number;
  keyboardType?: 'numeric' | 'url';
  placeholder?: string;
}) {
  return (
    <View style={styles.part}>
      <Text style={styles.hint}>{label}</Text>
      <TextInput
        {...input}
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        editable={!disabled}
        multiline={lines > 1}
        autoCapitalize={input.keyboardType === 'url' ? 'none' : undefined}
        placeholderTextColor={colors.gray500}
        style={[styles.input, lines > 1 && { minHeight: 20 * lines, textAlignVertical: 'top' }]}
      />
    </View>
  );
}

/** Everything that would leave the Hub, as it would leave. */
function Content({ draft, senderName }: { draft: OutreachDraftWire; senderName: string }) {
  const { kind, rules, target } = draft;
  const rulesUrl = webLink(rules?.url);
  const source = webLink(target.sourceUrl);
  return (
    <>
      {rules ? (
        <Part label={COPY.rules}>
          {rules.quotes.map((quote) => (
            <Text key={quote} style={styles.quote}>
              {quote}
            </Text>
          ))}
          {rulesUrl ? <Link href={rulesUrl} label={COPY.rulesPage} /> : null}
          {rules.found !== true ? <Text style={styles.warn}>{COPY.rulesUnchecked}</Text> : null}
        </Part>
      ) : null}
      {source ? (
        <Part label={COPY.addressFrom}>
          <Link href={source} label={source} />
        </Part>
      ) : null}
      {draft.sendsFrom && kind !== 'announcement' ? (
        <Part label={COPY.sendsFrom}>
          <Text style={styles.text} testID="outreach-from">
            {draft.sendsFrom}
          </Text>
        </Part>
      ) : null}
      {kind === 'announcement' && !isSent(draft) ? (
        <Part label={COPY.recipients}>{recipientsText(draft)}</Part>
      ) : null}
      {draft.subject ? <Part label={COPY.subject}>{draft.subject}</Part> : null}
      {draft.form ? (
        <Part label={COPY.form}>
          <View testID="outreach-form">
            {formRows(draft, senderName).map(({ label, value }, i) => (
              <Text key={i} style={styles.text}>
                {`${label}: ${value}`}
              </Text>
            ))}
          </View>
        </Part>
      ) : (
        <Part label={hasAddedLines(draft) ? COPY.wholeMessage : COPY.text}>
          <Text style={styles.text} selectable testID="outreach-text">
            {shownText(draft)}
          </Text>
        </Part>
      )}
    </>
  );
}

function OpenForm({ draft, view }: { draft: OutreachDraftWire; view: OutreachView }) {
  const form = view.formOf(draft.id)!;
  const set = (next: object) => view.setForm(draft.id, { ...form, ...next });
  const submit = {
    edit: view.busy ? COPY.saving : COPY.save,
    decline: COPY.decline,
    sent: COPY.confirmSent,
  }[form.type];
  return (
    <View style={styles.form} testID={`outreach-form-${form.type}`}>
      {form.type === 'edit' ? (
        <>
          {draft.kind === 'message' || draft.kind === 'announcement' ? (
            <Field
              label={COPY.subject}
              value={form.subject}
              disabled={view.busy}
              onChange={(subject) => set({ subject })}
            />
          ) : null}
          {draft.form ? (
            <>
              {draft.form.fields.map((field, i) => (
                <Field
                  key={i}
                  label={field.label}
                  value={form.values[i] ?? ''}
                  disabled={view.busy}
                  onChange={(value) => set({ values: withValue(form.values, i, value) })}
                />
              ))}
              <Text style={styles.hint}>{COPY.formHint}</Text>
            </>
          ) : (
            <Field
              label={COPY.text}
              value={form.text}
              lines={10}
              disabled={view.busy}
              onChange={(text) => set({ text })}
            />
          )}
        </>
      ) : null}
      {form.type === 'decline' ? (
        <>
          <Field
            label={COPY.declineReason}
            value={form.reason}
            lines={2}
            maxLength={OUTREACH_DECLINE_REASON_MAX}
            disabled={view.busy}
            onChange={(reason) => set({ reason })}
          />
          {draft.kind === 'message' ? (
            <View style={styles.row}>
              <Switch
                accessibilityLabel={COPY.neverContact}
                value={form.neverContact}
                disabled={view.busy}
                onValueChange={(neverContact) => set({ neverContact })}
              />
              <Text style={[styles.text, styles.grow]}>{COPY.neverContact}</Text>
            </View>
          ) : null}
        </>
      ) : null}
      {form.type === 'sent' ? (
        <>
          <Field
            label={COPY.sentDayFormat}
            value={form.day}
            disabled={view.busy}
            onChange={(day) => set({ day })}
          />
          <Field
            label={COPY.sentUrl}
            value={form.url}
            placeholder="https://"
            keyboardType="url"
            disabled={view.busy}
            onChange={(url) => set({ url })}
          />
        </>
      ) : null}
      <View style={styles.actions}>
        <Button
          primary
          label={submit}
          disabled={view.busy}
          onPress={() => void view.submit(draft)}
          testID="outreach-submit"
        />
        <Button
          label={COPY.cancel}
          disabled={view.busy}
          onPress={() => view.setForm(draft.id, null)}
        />
      </View>
    </View>
  );
}

function CopyButton({ text, label, testID }: { text: string; label: string; testID?: string }) {
  const [result, setResult] = useState<{ of: string; ok: boolean } | null>(null);
  // What is in the clipboard is not this text any more once it was edited.
  const shown = result?.of === text ? result : null;
  return (
    <>
      <Button
        label={shown?.ok ? COPY.copied : label}
        onPress={() =>
          void copyToClipboard(text, { exact: true }).then((ok) => setResult({ of: text, ok }))
        }
        testID={testID}
      />
      {shown?.ok === false ? <Problem text={COPY.copyFailed} /> : null}
    </>
  );
}

function Actions({
  draft,
  view,
  senderName,
}: {
  draft: OutreachDraftWire;
  view: OutreachView;
  senderName: string;
}) {
  const can = draftActions(draft);
  const link = targetLink(draft);
  return (
    <View style={styles.actions} testID="outreach-actions">
      {can.approve ? (
        <Button
          primary
          label={COPY.approve}
          disabled={view.busy}
          onPress={() => void view.approve(draft)}
          testID="outreach-approve"
        />
      ) : null}
      {can.copy ? (
        <CopyButton text={copyText(draft, senderName)} label={COPY.copy} testID="outreach-copy" />
      ) : null}
      {can.copy && hasAddedLines(draft) ? (
        <CopyButton text={draft.fullText} label={COPY.copyWhole} />
      ) : null}
      {can.edit ? (
        <Button
          label={COPY.edit}
          disabled={view.busy}
          onPress={() => view.startEdit(draft)}
          testID="outreach-edit"
        />
      ) : null}
      {can.markSent ? (
        <Button
          label={COPY.markSent}
          disabled={view.busy}
          onPress={() => view.startSent(draft)}
          testID="outreach-mark-sent"
        />
      ) : null}
      {can.decline ? (
        <Button
          label={COPY.decline}
          disabled={view.busy}
          onPress={() => view.startDecline(draft)}
          testID="outreach-decline"
        />
      ) : null}
      {link ? <Link href={link.href} label={link.label} testID="outreach-target" /> : null}
    </View>
  );
}

function Draft({
  draft,
  view,
  senderName,
}: {
  draft: OutreachDraftWire;
  view: OutreachView;
  senderName: string;
}) {
  const answered = isAnswered(draft);
  const [open, setOpen] = useState(false);
  const form = view.formOf(draft.id);
  const problem = view.problemOf(draft.id);
  const detail = draftDetail(draft);
  const { onApproval, result } = draft;
  const sentUrl = webLink(result.url);
  const waits = needsPerson(draft);
  const lapse = lapseText(draft);
  return (
    <View style={styles.card} testID={`outreach-draft-${draft.id}`}>
      <Text style={styles.name}>{targetName(draft)}</Text>
      <Text style={waits ? styles.warn : styles.hint} testID="outreach-state">
        {draftStateLabel(draft)}
        {isSent(draft) && result.sentAt ? `, ${dayOf(result.sentAt)}` : ''}
      </Text>
      <Part label={COPY.reason}>{draft.reason}</Part>
      {lapse ? (
        <Text style={styles.warn} testID="outreach-lapse">
          {lapse}
        </Text>
      ) : null}
      {detail ? (
        <Text style={styles.warn} testID="outreach-detail">
          {detail}
        </Text>
      ) : null}
      {isSent(draft) ? (
        <View style={styles.part} testID="outreach-result">
          {result.text ? <Text style={styles.text}>{result.text}</Text> : null}
          {sentUrl ? <Link href={sentUrl} label={COPY.sentLink} /> : null}
          {draft.withoutAsking ? <Text style={styles.text}>{COPY.withoutAsking}</Text> : null}
          {result.repliedAt ? (
            <Text style={styles.text}>{`They answered on ${dayOf(result.repliedAt)}.`}</Text>
          ) : null}
          <Text style={styles.text}>{broughtText(result)}</Text>
        </View>
      ) : null}
      {answered && !form ? (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
          testID="outreach-show"
        >
          <Text style={styles.link}>{open ? COPY.hide : COPY.show}</Text>
        </TouchableOpacity>
      ) : null}
      {form?.type !== 'edit' && (!answered || open || form) ? (
        <Content draft={draft} senderName={senderName} />
      ) : null}
      {(waits || (open && draft.state === 'declined')) && draft.canDecide ? (
        <Text style={styles.text} testID="outreach-on-approval">
          {whatNow(draft)}
        </Text>
      ) : null}
      {problem && problem !== detail && problem !== onApproval.text ? (
        <Problem text={problem} />
      ) : null}
      {form ? (
        <OpenForm draft={draft} view={view} />
      ) : !answered || open ? (
        <Actions draft={draft} view={view} senderName={senderName} />
      ) : null}
    </View>
  );
}

function Group({
  group,
  view,
  data,
}: {
  group: DraftGroup;
  view: OutreachView;
  data: OutreachWire;
}) {
  const [all, setAll] = useState(false);
  const { senderName } = data.settings;
  const answered = all ? group.answered : group.answered.slice(0, ANSWERED_SHOWN);
  const more = group.answered.length - answered.length;
  const { email, problem, seesReplies } = data.gmail;
  return (
    <View style={styles.group} testID={`outreach-${group.kind}`}>
      <Text style={styles.heading}>{group.title}</Text>
      {group.kind === 'message' ? (
        <Text style={styles.hint} testID="outreach-gmail">
          {email ? `${COPY.gmail} ${email}. ` : ''}
          {problem ?? (seesReplies ? '' : OUTREACH_COPY.seesNoReplies)}
        </Text>
      ) : null}
      {group.open.length + group.answered.length === 0 ? (
        <Text style={styles.hint}>{COPY.kindEmpty}</Text>
      ) : null}
      {[...group.open, ...answered].map((draft) => (
        <Draft key={draft.id} draft={draft} view={view} senderName={senderName} />
      ))}
      {more > 0 ? <Button label={`Show ${more} more`} onPress={() => setAll(true)} /> : null}
    </View>
  );
}

function ApproveAll({ view }: { view: OutreachView }) {
  const { asked, outcome, approvable } = view;
  return (
    <>
      {!asked && approvable.length > 0 ? (
        <>
          <Button
            primary
            label={`${COPY.approveAll} (${approvable.length})`}
            disabled={view.busy || view.editing}
            onPress={view.startApproveAll}
            testID="outreach-approve-all-start"
          />
          {view.editing ? <Text style={styles.hint}>{COPY.approveAllEditing}</Text> : null}
        </>
      ) : null}
      {asked ? (
        <View style={[styles.card, styles.ask]}>
          <Text style={styles.text} testID="outreach-approve-all-question">
            {approveAllQuestion(asked)}
          </Text>
          <View style={styles.actions}>
            <Button
              primary
              label={COPY.approveAllYes}
              disabled={view.busy || view.editing}
              onPress={() => void view.approveAll()}
              testID="outreach-approve-all-yes"
            />
            <Button label={COPY.cancel} disabled={view.busy} onPress={view.cancelApproveAll} />
          </View>
        </View>
      ) : null}
      {outcome ? (
        <View testID="outreach-outcome">
          <Text style={styles.text}>{approveAllResult(outcome)}</Text>
          {outcome.failed.map(({ id, name, why }) => (
            <Text key={id} style={styles.warn}>{`${name}: ${why}`}</Text>
          ))}
        </View>
      ) : null}
    </>
  );
}

function Settings({ view, data }: { view: OutreachView; data: OutreachWire }) {
  const { settings: form } = view;
  if (!form || (!data.canChange && !data.canSendWithoutAsking)) return null;
  return (
    <View style={styles.card} testID="outreach-settings">
      <Text style={styles.heading}>{COPY.settings}</Text>
      <Field
        label={OUTREACH_COPY.everyDays}
        value={form.everyDays}
        keyboardType="numeric"
        disabled={view.busy}
        onChange={(everyDays) => view.setSettings({ everyDays })}
      />
      <Text style={styles.hint}>{OUTREACH_COPY.everyDaysHint}</Text>
      {data.canSendWithoutAsking ? (
        <View style={styles.group} testID="outreach-owner-settings">
          <Text style={styles.hint}>{COPY.settingsOwner}</Text>
          {(['senderName', 'senderAddress'] as const).map((key) => (
            <Field
              key={key}
              label={OUTREACH_COPY[key]}
              value={form[key]}
              disabled={view.busy}
              onChange={(value) => view.setSettings({ [key]: value })}
            />
          ))}
          <Text style={styles.hint}>{OUTREACH_COPY.senderHint}</Text>
          {data.settings.kinds.map(({ kind, label, note, sentToday, lapsed }) => {
            const { on, limit } = form.kinds[kind];
            const name = `${label}: ${OUTREACH_COPY.sendWithoutAsking}`;
            return (
              <View key={kind} style={styles.kind} testID={`outreach-kind-${kind}`}>
                <View style={styles.row}>
                  <Switch
                    accessibilityLabel={name}
                    value={on}
                    disabled={view.busy}
                    onValueChange={(next) => view.setKind(kind, { on: next })}
                    testID={`outreach-switch-${kind}`}
                  />
                  <Text style={[styles.text, styles.grow]}>{name}</Text>
                </View>
                <Text style={on ? styles.warn : styles.hint}>
                  {unaskedText(kind, limitOf(kind, limit), data.gmail.email)}
                </Text>
                <Text style={styles.hint}>{note}</Text>
                {lapsed ? <Text style={styles.warn}>{lapsed}</Text> : null}
                {view.waitsForApproval(kind) ? (
                  <Text style={styles.warn}>{COPY.waitsForApproval}</Text>
                ) : null}
                <Field
                  label={OUTREACH_COPY.dailyLimit}
                  value={limit}
                  keyboardType="numeric"
                  disabled={view.busy}
                  onChange={(next) => view.setKind(kind, { limit: next })}
                />
                <Text style={styles.hint}>{`Sent today: ${sentToday}`}</Text>
              </View>
            );
          })}
        </View>
      ) : null}
      {view.settingsProblem ? <Problem text={view.settingsProblem} /> : null}
      <Button
        primary
        label={COPY.save}
        disabled={view.busy || !view.settingsChanged}
        onPress={() => void view.saveSettings()}
        testID="outreach-settings-save"
      />
    </View>
  );
}

function Outreach({ project, revision }: { project: any; revision: unknown }) {
  const view = useOutreach(api, project, revision);
  useVisibleIntervalRefresh(view.reload, AUTONOMY_REFRESH_MS);
  const { data } = view;
  return (
    <>
      {view.failed ? (
        <View style={styles.part} testID="outreach-failed">
          <Problem text={COPY.failed} />
          <Button label={COPY.retry} onPress={() => void view.reload()} />
        </View>
      ) : null}
      {!data && !view.failed ? <ActivityIndicator color={colors.gray400} /> : null}
      {data ? (
        <>
          <Text style={styles.text} testID="outreach-waiting">
            {data.waiting > 0 ? `${waitingTitle(data.waiting)}.` : COPY.nothingWaits}
          </Text>
          <Text style={styles.hint} testID="outreach-run">
            {runText(data)}
          </Text>
          <ApproveAll view={view} />
          {data.drafts.length === 0 ? (
            <Text style={styles.hint}>{COPY.none}</Text>
          ) : (
            draftGroups(data.drafts).map((group) => (
              <Group key={group.kind} group={group} view={view} data={data} />
            ))
          )}
          <Settings view={view} data={data} />
        </>
      ) : null}
    </>
  );
}

/**
 * The drafts of a project's outreach agent, with the same fields and actions as the web
 * page. Nothing for a project without the self-running option.
 */
export default function OutreachScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects, outreachChanges } = useApp();
  const revision = useOutreachRevision(projects, outreachChanges);
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  if (!hasOutreach(project)) return null;
  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <ProjectScreenHeader
        title={OUTREACH_COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        testID="outreach-page"
      >
        <Text style={styles.hint}>{OUTREACH_COPY.hint}</Text>
        <Outreach key={project.id} project={project} revision={revision} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray900 },
  content: { padding: 16, paddingBottom: 48, gap: 12 },
  card: { padding: 12, gap: 10, borderWidth: 1, borderColor: colors.gray800, borderRadius: 8 },
  ask: { borderColor: colors.amber400 },
  group: { gap: 12 },
  part: { gap: 4 },
  form: { gap: 10 },
  kind: { gap: 6, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  grow: { flex: 1 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  heading: { fontSize: 16, fontWeight: '600', color: colors.white },
  name: { fontSize: 15, fontWeight: '600', color: colors.white },
  text: { fontSize: 14, color: colors.gray200 },
  quote: {
    fontSize: 14,
    color: colors.gray200,
    borderLeftWidth: 2,
    borderLeftColor: colors.gray700,
    paddingLeft: 8,
  },
  link: { fontSize: 14, color: colors.sky400 },
  hint: { fontSize: 12, color: colors.gray400 },
  warn: { fontSize: 13, color: colors.amber400 },
  problem: { fontSize: 13, color: colors.red400 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    color: colors.gray200,
  },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
  primary: { backgroundColor: colors.blue600 },
  buttonText: { fontSize: 14, color: colors.white },
  off: { opacity: 0.5 },
});
