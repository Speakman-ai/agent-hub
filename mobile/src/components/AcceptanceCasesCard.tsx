import React, { useCallback, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Pencil,
  Trash2,
} from 'lucide-react-native';
import {
  EMPTY_CASE_FIELDS,
  acceptanceCaseDecisionText,
  acceptanceCaseFields,
  acceptanceCaseStaleText,
  acceptanceCaseStateLabel,
  caseFieldsComplete,
  withMovedCase,
  withSavedCase,
  withoutCase,
  type AcceptanceCaseFields,
  type AcceptanceCaseSource,
  type ReviewedCaseList,
} from '@shared/utils/acceptanceCaseReview';
import {
  ACCEPTANCE_CASE_LIMITS as LIMITS,
  type AcceptanceCase,
  type AcceptanceCaseState,
} from '@shared/utils/acceptanceCases';
import { QA_SCREEN_SIZES, qaScreenSizeLabel } from '@shared/utils/qaScreenSize';
import { useAcceptanceCases } from '@shared/hooks/useAcceptanceCases';
import { useEventsMissed } from '../hooks/useEventsMissed';
import { api } from '../utils/api';
import { subscribeToCaseList } from '../utils/caseListEvents';
import { colors } from '../theme/colors';

const ORANGE = '#FDBA74';
const STATE_TONES: Record<AcceptanceCaseState, { bg: string; fg: string }> = {
  none: { bg: colors.gray700_40, fg: colors.gray300 },
  drafting: { bg: colors.sky500_15, fg: colors.sky300 },
  draft: { bg: colors.amber900_40, fg: colors.amber400 },
  approved: { bg: colors.emerald900_40, fg: colors.emerald300 },
  stale: { bg: 'rgba(249, 115, 22, 0.15)', fg: ORANGE },
  not_needed: { bg: colors.gray700_40, fg: colors.gray300 },
};

/** The case being written: `id` is null for a new one, `revision` the list it was started on. */
interface Editing {
  id: string | null;
  fields: AcceptanceCaseFields;
  revision: number;
}

function Button({
  label,
  onPress,
  disabled = false,
  primary = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary && styles.buttonPrimary, disabled && styles.disabled]}
    >
      <Text style={[styles.buttonText, primary && styles.buttonPrimaryText]}>{label}</Text>
    </TouchableOpacity>
  );
}

function IconButton({
  label,
  hint,
  dimmed = false,
  disabled = false,
  onPress,
  children,
}: {
  label: string;
  hint?: string;
  /** Looks disabled, but pressing it says why. */
  dimmed?: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.iconButton, (disabled || dimmed) && styles.disabled]}
    >
      {children}
    </TouchableOpacity>
  );
}

/** A full-screen form. Its buttons are at the top, where the keyboard never covers them. */
function FormSheet({
  title,
  submitLabel,
  submitDisabled,
  notice,
  onSubmit,
  onCancel,
  children,
}: {
  title: string;
  submitLabel: string;
  submitDisabled: boolean;
  notice: string | null;
  onSubmit: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <Modal visible animationType="slide" onRequestClose={onCancel}>
      <SafeAreaView style={styles.sheet} testID="acceptance-case-form">
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.sheetHeader}>
            <Button label="Cancel" onPress={onCancel} />
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {title}
            </Text>
            <Button label={submitLabel} primary disabled={submitDisabled} onPress={onSubmit} />
          </View>
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.sheetContent}
            keyboardShouldPersistTaps="handled"
          >
            {notice ? (
              <Text
                style={styles.notice}
                accessibilityRole="alert"
                testID="acceptance-cases-notice"
              >
                {notice}
              </Text>
            ) : null}
            {children}
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

function CaseFields({
  fields,
  onChange,
}: {
  fields: AcceptanceCaseFields;
  onChange: (patch: Partial<AcceptanceCaseFields>) => void;
}) {
  const input = (
    label: string,
    value: string,
    maxLength: number,
    set: (text: string) => void,
    props: Partial<React.ComponentProps<typeof TextInput>> = {},
  ) => (
    <View>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        maxLength={maxLength}
        onChangeText={set}
        {...props}
        style={[styles.input, props.multiline && styles.multiline]}
      />
    </View>
  );
  return (
    <>
      {input('Title', fields.title, LIMITS.title, (title) => onChange({ title }), {
        autoFocus: true,
      })}
      {input('Steps', fields.steps, LIMITS.steps, (steps) => onChange({ steps }), {
        multiline: true,
      })}
      {input(
        'Expected result',
        fields.expected,
        LIMITS.expected,
        (expected) => onChange({ expected }),
        { multiline: true },
      )}
      <View>
        <Text style={styles.fieldLabel}>Screen size</Text>
        <View style={styles.chips}>
          {QA_SCREEN_SIZES.map((size) => {
            const selected = fields.screenSize === size;
            return (
              <TouchableOpacity
                key={size}
                accessibilityRole="button"
                accessibilityLabel={qaScreenSizeLabel(size)}
                accessibilityState={{ selected }}
                onPress={() => onChange({ screenSize: size })}
                style={[styles.chip, selected && styles.chipSelected]}
              >
                <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                  {qaScreenSizeLabel(size)}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
      {input(
        'Feature (optional)',
        fields.featureId ?? '',
        LIMITS.featureId,
        (featureId) => onChange({ featureId: featureId || null }),
        { autoCapitalize: 'none', autoCorrect: false },
      )}
    </>
  );
}

function CaseRow({ item, actions }: { item: AcceptanceCase; actions: ReactNode }) {
  return (
    <View style={styles.case} testID="acceptance-case">
      <Text style={styles.caseTitle} testID="acceptance-case-title">
        {item.title}
      </Text>
      <Text style={styles.caseLabel}>Steps</Text>
      <Text style={styles.caseText}>{item.steps}</Text>
      <Text style={styles.caseLabel}>Expected</Text>
      <Text style={styles.caseText}>{item.expected}</Text>
      <View style={styles.caseFooter}>
        <View style={styles.caseMeta}>
          <Text style={styles.metaText}>{qaScreenSizeLabel(item.screenSize)}</Text>
          {item.featureId ? <Text style={styles.metaText}>Feature: {item.featureId}</Text> : null}
          {item.covers ? <Text style={styles.metaText}>Covers: {item.covers}</Text> : null}
        </View>
        {actions}
      </View>
    </View>
  );
}

/** Open while the list needs a look: to approve it, or to see what the Hub approved. */
function opensByItself(list: ReviewedCaseList): boolean {
  return (
    (list.state === 'none' && !!list.draftError) ||
    list.state === 'draft' ||
    list.state === 'stale' ||
    (list.state === 'approved' && list.decision?.by === 'auto')
  );
}

/** What the person chose per session, for as long as its list stays in that state. */
const openChoices = new Map<string, { state: AcceptanceCaseState; open: boolean }>();

/**
 * The acceptance cases of a card or a session, to read, edit and approve.
 * `chat` is pinned in a session's conversation, folds, and shows nothing while
 * there is no list; `card` is a section of the card detail. Give it a `key` per
 * session or card.
 */
export default function AcceptanceCasesCard({
  source,
  variant,
  canEdit = true,
}: {
  source: AcceptanceCaseSource;
  variant: 'chat' | 'card';
  /** Without it the list is read-only. */
  canEdit?: boolean;
}) {
  const subscribeMissed = useEventsMissed();
  const subscribe = useCallback(
    (of: AcceptanceCaseSource, changed: () => void) => {
      const offEvents = subscribeToCaseList(of, changed);
      const offMissed = subscribeMissed(changed);
      return () => {
        offEvents();
        offMissed();
      };
    },
    [subscribeMissed],
  );
  const cases = useAcceptanceCases(source, { api, subscribe });
  const { list, busy, notice } = cases;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [, rerender] = useState(0);
  const chat = variant === 'chat';
  const chatSessionId = chat && 'sessionId' in source ? source.sessionId : null;

  if (!list) {
    if (!cases.loadError) return null;
    return (
      <View style={chat ? styles.chatError : styles.section} testID="acceptance-cases-error">
        <Text style={styles.errorText}>Acceptance cases: {cases.loadError}</Text>
        <Button label="Try again" onPress={() => void cases.reload()} />
      </View>
    );
  }
  if (chat && list.state === 'none' && !list.draftError) return null;

  const { state } = list;
  const choice = chatSessionId ? openChoices.get(chatSessionId) : undefined;
  const open = !chatSessionId || (choice?.state === state ? choice.open : opensByItself(list));
  const setOpen = (next: boolean) => {
    if (!chatSessionId) return;
    openChoices.set(chatSessionId, { state, open: next });
    rerender((n) => n + 1);
  };

  const formOpen = !!editing || reason !== null;
  const locked = busy || formOpen;
  const decision = acceptanceCaseDecisionText(list);
  const stale = acceptanceCaseStaleText(list);
  const nothingToTest = state === 'draft' && list.cases.length === 0;
  const canApprove = (state === 'draft' || state === 'stale') && list.cases.length > 0;

  async function saveCase() {
    if (!editing || !list) return;
    const result = await cases.save(
      withSavedCase(list.cases, editing.id, editing.fields),
      editing.revision,
    );
    // After a conflict the text stays, and the next save goes on top of the newest list.
    if (result === 'done') setEditing(null);
    else if (result === 'conflict') {
      setEditing((e) => e && { ...e, revision: cases.latestRevision() });
    }
  }

  async function saveNotNeeded() {
    if (reason !== null && (await cases.markNotNeeded(reason)) === 'done') setReason(null);
  }

  const removeCase = (item: AcceptanceCase) => {
    if (list.cases.length === 1) {
      Alert.alert(
        'This is the only case',
        'A list needs at least one case. Mark it as not needed instead.',
      );
      return;
    }
    void cases.save(withoutCase(list.cases, item.id));
  };

  const rowActions = (item: AcceptanceCase, index: number) =>
    canEdit ? (
      <View style={styles.rowActions}>
        <IconButton
          label={`Move up: ${item.title}`}
          disabled={locked || index === 0}
          onPress={() => void cases.save(withMovedCase(list.cases, item.id, -1))}
        >
          <ArrowUp size={16} color={colors.gray400} />
        </IconButton>
        <IconButton
          label={`Move down: ${item.title}`}
          disabled={locked || index === list.cases.length - 1}
          onPress={() => void cases.save(withMovedCase(list.cases, item.id, 1))}
        >
          <ArrowDown size={16} color={colors.gray400} />
        </IconButton>
        <IconButton
          label={`Edit: ${item.title}`}
          disabled={locked}
          onPress={() =>
            setEditing({ id: item.id, fields: acceptanceCaseFields(item), revision: list.revision })
          }
        >
          <Pencil size={16} color={colors.gray400} />
        </IconButton>
        <IconButton
          label={`Remove: ${item.title}`}
          hint={
            list.cases.length === 1
              ? 'A list needs at least one case. Mark it as not needed instead.'
              : undefined
          }
          dimmed={list.cases.length === 1}
          disabled={locked}
          onPress={() => removeCase(item)}
        >
          <Trash2 size={16} color={colors.gray400} />
        </IconButton>
      </View>
    ) : null;

  const title = (
    <>
      <ClipboardCheck size={14} color={colors.gray400} />
      <Text style={chat ? styles.chatTitle : styles.sectionTitle}>Acceptance cases</Text>
      <View style={[styles.state, { backgroundColor: STATE_TONES[state].bg }]}>
        {state === 'drafting' ? (
          <ActivityIndicator size="small" color={STATE_TONES[state].fg} />
        ) : null}
        <Text
          style={[styles.stateText, { color: STATE_TONES[state].fg }]}
          testID="acceptance-cases-state"
        >
          {acceptanceCaseStateLabel(list)}
        </Text>
      </View>
      {chat && list.cases.length > 0 ? (
        <Text style={styles.metaText}>
          {`${list.cases.length} ${list.cases.length === 1 ? 'case' : 'cases'}`}
        </Text>
      ) : null}
    </>
  );

  const body = (
    <View style={styles.stack}>
      {state === 'none' ? (
        <Text style={styles.metaText}>
          What the change must do, agreed before it is built. There are no cases yet.
        </Text>
      ) : null}
      {state === 'drafting' ? (
        <Text style={styles.draftingText} testID="acceptance-cases-drafting">
          A session is writing the cases. They appear here when it is done.
        </Text>
      ) : null}
      {decision ? (
        <Text style={styles.decision} testID="acceptance-cases-decision">
          {decision}
          {list.decision ? `, ${new Date(list.decision.at).toLocaleString()}` : ''}
        </Text>
      ) : null}
      {stale ? (
        <Text style={styles.stale} testID="acceptance-cases-stale">
          {stale}
        </Text>
      ) : null}
      {/* The Hub keeps the last failure until the draft being written is done. */}
      {list.draftError && state !== 'drafting' ? (
        <Text style={styles.draftError} testID="acceptance-cases-draft-error">
          {`Drafting failed: ${list.draftError}`}
        </Text>
      ) : null}
      {list.noCasesReason ? (
        <Text style={styles.caseText} testID="acceptance-cases-reason">
          {`${nothingToTest ? 'Nothing to test' : 'Reason'}: ${list.noCasesReason}`}
        </Text>
      ) : null}
      {list.cases.map((item, index) => (
        <CaseRow key={item.id} item={item} actions={rowActions(item, index)} />
      ))}
    </View>
  );

  const messages = (
    <>
      {notice && !formOpen ? (
        <Text style={styles.notice} accessibilityRole="alert" testID="acceptance-cases-notice">
          {notice}
        </Text>
      ) : null}
      {cases.confirmRedraft ? (
        <View style={styles.confirm} testID="acceptance-cases-confirm-redraft">
          <Text style={styles.confirmText}>
            This list is already decided. Drafting again replaces it, and it needs a new approval.
          </Text>
          <View style={styles.actions}>
            <Button
              label="Draft again"
              primary
              disabled={busy}
              onPress={() => void cases.draft(true)}
            />
            <Button label="Keep this list" onPress={cases.cancelRedraft} />
          </View>
        </View>
      ) : null}
    </>
  );

  const actions = canEdit ? (
    <View style={styles.actions} testID="acceptance-cases-actions">
      {canApprove ? (
        <Button label="Approve" primary disabled={locked} onPress={() => void cases.approve()} />
      ) : null}
      <Button
        label="Add case"
        disabled={locked || list.cases.length >= LIMITS.cases}
        onPress={() => setEditing({ id: null, fields: EMPTY_CASE_FIELDS, revision: list.revision })}
      />
      {state === 'not_needed' ? null : (
        <Button
          label="Mark as not needed"
          primary={nothingToTest}
          disabled={locked}
          onPress={() => setReason(list.noCasesReason ?? '')}
        />
      )}
      {state === 'drafting' ? null : (
        <Button
          label={state === 'none' ? 'Draft cases' : 'Draft cases again'}
          disabled={locked || cases.draftUnavailable}
          onPress={() => void cases.draft()}
        />
      )}
      {cases.draftUnavailable ? (
        <Text style={styles.metaText}>Drafting is not available yet.</Text>
      ) : null}
      {busy ? <ActivityIndicator size="small" color={colors.gray500} /> : null}
    </View>
  ) : null;

  const forms = (
    <>
      {editing ? (
        <FormSheet
          title={editing.id ? 'Edit case' : 'Add case'}
          submitLabel="Save case"
          submitDisabled={busy || !caseFieldsComplete(editing.fields)}
          notice={notice && `${notice} Your text is still here; save again to apply it.`}
          onSubmit={() => void saveCase()}
          onCancel={() => setEditing(null)}
        >
          <CaseFields
            fields={editing.fields}
            onChange={(patch) =>
              setEditing((e) => e && { ...e, fields: { ...e.fields, ...patch } })
            }
          />
        </FormSheet>
      ) : null}
      {reason !== null ? (
        <FormSheet
          title="No cases needed"
          submitLabel="Mark as not needed"
          submitDisabled={busy}
          notice={notice}
          onSubmit={() => void saveNotNeeded()}
          onCancel={() => setReason(null)}
        >
          <Text style={styles.fieldLabel}>Why no cases are needed (optional)</Text>
          <TextInput
            accessibilityLabel="Why no cases are needed (optional)"
            autoFocus
            multiline
            value={reason}
            maxLength={LIMITS.reason}
            onChangeText={setReason}
            style={[styles.input, styles.multiline]}
          />
        </FormSheet>
      ) : null}
    </>
  );

  if (!chat) {
    return (
      <View style={styles.section} testID="acceptance-cases-section">
        <View style={styles.heading}>{title}</View>
        {body}
        {messages}
        {actions}
        {forms}
      </View>
    );
  }

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={styles.chat} testID="acceptance-cases-chat">
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={`Acceptance cases, ${acceptanceCaseStateLabel(list)}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.chatHeading}
        testID="acceptance-cases-fold"
      >
        <Chevron size={14} color={colors.gray500} />
        {title}
      </TouchableOpacity>
      {open ? (
        <View style={styles.chatBody}>
          <ScrollView
            style={styles.chatScroll}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
          >
            {body}
          </ScrollView>
          {messages}
          {actions}
        </View>
      ) : null}
      {forms}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  stack: { gap: 8 },
  section: { marginTop: 16, gap: 8 },
  heading: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  sectionTitle: { color: colors.gray400, fontSize: 12, fontWeight: '600' },
  // Gives up height before the composer does when the keyboard is open.
  chat: {
    flexShrink: 1,
    minHeight: 40,
    marginHorizontal: 12,
    marginTop: 8,
    marginBottom: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    overflow: 'hidden',
  },
  chatHeading: {
    flexShrink: 0,
    minHeight: 40,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignContent: 'center',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  chatTitle: { color: colors.gray100, fontSize: 14, fontWeight: '500' },
  chatBody: {
    flexShrink: 1,
    minHeight: 0,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  chatScroll: { flexGrow: 0, flexShrink: 1, maxHeight: 260 },
  chatError: { marginHorizontal: 12, marginTop: 8, gap: 6, alignItems: 'flex-start' },
  errorText: { color: colors.red400, fontSize: 12 },
  state: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  stateText: { fontSize: 11, fontWeight: '500' },
  metaText: { color: colors.gray500, fontSize: 11 },
  draftingText: { color: colors.sky300, fontSize: 12 },
  decision: { color: colors.gray400, fontSize: 12 },
  stale: {
    color: ORANGE,
    fontSize: 12,
    borderWidth: 1,
    borderColor: 'rgba(154, 52, 18, 0.6)',
    borderRadius: 8,
    padding: 8,
  },
  draftError: {
    color: colors.red400,
    fontSize: 12,
    borderWidth: 1,
    borderColor: colors.red900_50,
    borderRadius: 8,
    padding: 8,
  },
  notice: { color: colors.amber400, fontSize: 12 },
  confirm: {
    gap: 8,
    borderWidth: 1,
    borderColor: 'rgba(217, 119, 6, 0.5)',
    borderRadius: 8,
    padding: 10,
  },
  confirmText: { color: colors.amber400, fontSize: 12 },
  case: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    backgroundColor: colors.gray950,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  caseTitle: { color: colors.gray100, fontSize: 14, fontWeight: '500' },
  caseLabel: { color: colors.gray500, fontSize: 12, marginTop: 4 },
  caseText: { color: colors.gray300, fontSize: 12, lineHeight: 17 },
  caseFooter: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  caseMeta: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 2 },
  rowActions: { flexDirection: 'row', flexShrink: 0 },
  iconButton: { padding: 8 },
  disabled: { opacity: 0.35 },
  actions: {
    flexShrink: 0,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  button: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray800,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  buttonPrimary: { backgroundColor: colors.indigo600, borderColor: colors.indigo600 },
  buttonText: { color: colors.gray200, fontSize: 12, fontWeight: '500' },
  buttonPrimaryText: { color: colors.white },
  sheet: { flex: 1, backgroundColor: colors.gray950 },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  sheetTitle: {
    flex: 1,
    textAlign: 'center',
    color: colors.gray200,
    fontSize: 14,
    fontWeight: '600',
  },
  sheetContent: { padding: 14, gap: 14 },
  fieldLabel: { color: colors.gray400, fontSize: 12, marginBottom: 4 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    color: colors.gray100,
    fontSize: 15,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  // Long text scrolls inside the field, so the line being typed stays in view.
  multiline: { minHeight: 96, maxHeight: 180, textAlignVertical: 'top' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  chipSelected: { borderColor: colors.indigo500, backgroundColor: colors.indigo900_40 },
  chipText: { color: colors.gray400, fontSize: 12 },
  chipTextSelected: { color: colors.gray100 },
});
