import React, { useMemo, useState } from 'react';
import { StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import type { useQaSetup } from '@shared/hooks/useQaSetup';
import {
  QA_PRODUCTION_DATA_SWITCH,
  QA_PRODUCTION_DATA_SWITCH_HINT,
  QA_STEP_STATE_LABELS,
  qaScreenLine,
  type QaSetupAction,
  type QaSetupNotice,
  type QaSetupView,
  type QaStepState,
} from '@shared/utils/qaNextStep';
import {
  QA_READINESS_CHECK_LABELS,
  type QaReadinessCheck,
  type QaReadinessCheckStatus,
  type QaReadinessScreen,
} from '@shared/utils/qaReadiness';
import { QA_SETUP_LINK_TEXT } from '@shared/utils/qaSetup';
import { colors } from '../../theme/colors';
import AppIcon from '../AppIcon';
import { QaScreenshotGallery } from '../QaScreenshotGallery';
import { QaRunVideoButton } from '../QaRunVideo';

const STEP_ICON: Record<QaStepState, [string, string]> = {
  done: ['checkmark-circle', colors.emerald400],
  not_done: ['ellipse-outline', colors.gray500],
  not_checked: ['time-outline', colors.gray500],
};
const CHECK_STATUS: Record<QaReadinessCheckStatus, string> = {
  passed: 'Passed',
  failed: 'Failed',
  warning: 'To fix',
  skipped: 'Does not apply',
  not_checked: 'Not checked',
};

function Link({
  label,
  accessibilityLabel = label,
  disabled = false,
  expanded,
  onPress,
}: {
  label: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  expanded?: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.linkRow, disabled && styles.disabled]}
    >
      <Text style={styles.link}>{label}</Text>
    </TouchableOpacity>
  );
}

/** Mobile mirror of the web `FinalizeQaReadiness`; the rules are in `qaSetupView`. */
export default function FinalizeQaReadiness({
  view,
  qa,
  saving,
  productionLikeData,
  onProductionLikeData,
}: {
  view: QaSetupView;
  qa: ReturnType<typeof useQaSetup>;
  saving: boolean;
  productionLikeData: boolean;
  onProductionLikeData: (on: boolean) => void;
}) {
  const busy = qa.busy || saving;
  const { next } = view;
  const links = (actions: QaSetupAction[]) =>
    actions.length > 0 ? (
      <View style={styles.links}>
        {actions.map((action) => (
          <Link
            key={action.label}
            label={action.label}
            disabled={busy}
            onPress={() => qa.run(action)}
          />
        ))}
      </View>
    ) : null;
  const notices = (tone: QaSetupNotice['tone']) =>
    view.notices
      .filter((n) => n.tone === tone)
      .map((n) => (
        <View key={n.key} testID={`finalize-qa-notice-${n.key}`}>
          <Text style={tone === 'warn' ? styles.warning : styles.hint}>{n.text}</Text>
          {links(n.actions)}
        </View>
      ));

  return (
    <View style={styles.box} testID="finalize-qa-readiness">
      {next.kind !== 'not_applicable'
        ? view.steps.map((step) => (
            <View key={step.key} style={styles.step} testID={`finalize-qa-step-${step.key}`}>
              <AppIcon name={STEP_ICON[step.state][0]} size={16} color={STEP_ICON[step.state][1]} />
              <View style={styles.grow}>
                <Text style={styles.text}>
                  {step.label}
                  <Text style={styles.state}>
                    {`  ${QA_STEP_STATE_LABELS[step.state]}${step.tag ? ` · ${step.tag}` : ''}`}
                  </Text>
                </Text>
                <Text style={styles.hint}>{step.hint}</Text>
                {step.key === 'production_like' && view.showDataSwitch ? (
                  <View style={styles.switchRow}>
                    <View style={styles.grow}>
                      <Text style={styles.text}>{QA_PRODUCTION_DATA_SWITCH}</Text>
                      <Text style={styles.hint}>{QA_PRODUCTION_DATA_SWITCH_HINT}</Text>
                    </View>
                    <Switch
                      accessibilityLabel={QA_PRODUCTION_DATA_SWITCH}
                      value={productionLikeData}
                      disabled={busy}
                      onValueChange={onProductionLikeData}
                    />
                  </View>
                ) : null}
              </View>
            </View>
          ))
        : null}

      {notices('warn')}

      <View style={styles.next} testID="finalize-qa-next">
        {next.short ? <Text style={styles.hint}>Next step</Text> : null}
        <Text style={styles.text}>{next.text}</Text>
        {next.detail ? <Text style={styles.detail}>{next.detail}</Text> : null}
        {next.button ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={next.button.label}
            disabled={busy}
            onPress={() => qa.run(next.button!)}
            style={[
              styles.button,
              next.button.do === 'cancel_check' && styles.buttonQuiet,
              busy && styles.disabled,
            ]}
          >
            <Text style={styles.buttonText}>{next.button.label}</Text>
          </TouchableOpacity>
        ) : null}
        {links(next.others)}
        {qa.actionError ? (
          <Text style={styles.error} accessibilityRole="alert">
            {qa.actionError}
          </Text>
        ) : null}
      </View>

      {view.failed.length > 0 || view.gaps.length > 0 ? (
        <Text style={styles.detail}>Also to fix</Text>
      ) : null}
      {view.failed.map((c) => (
        <View key={c.id} testID={`finalize-qa-failed-${c.id}`}>
          <Text style={styles.text}>{`${QA_READINESS_CHECK_LABELS[c.id]}: ${c.detail}`}</Text>
          {c.nextStep ? <Text style={styles.hint}>{c.nextStep}</Text> : null}
        </View>
      ))}
      {view.gaps.map((gap) => (
        <View key={gap.code} testID={`finalize-qa-gap-${gap.code}`}>
          <Text style={styles.text}>{gap.message}</Text>
          {links(gap.fixes)}
        </View>
      ))}

      {notices('info')}

      {view.result ? <CheckDetails key={view.result.id} check={view.result} /> : null}
      {view.environmentLine ? <Text style={styles.hint}>{view.environmentLine}</Text> : null}
      {qa.data?.link.hidden && qa.data.link.mayStart ? (
        <View>
          <Text style={styles.hint}>{QA_SETUP_LINK_TEXT.hidden}</Text>
          <Link label={QA_SETUP_LINK_TEXT.show} disabled={busy} onPress={qa.showLink} />
        </View>
      ) : null}
    </View>
  );
}

/** What the last finished check looked at. */
function CheckDetails({ check }: { check: QaReadinessCheck }) {
  const [open, setOpen] = useState(false);
  return (
    <View testID="finalize-qa-check">
      <Link
        label={open ? 'Hide what the last check saw' : 'What the last check saw'}
        expanded={open}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <View style={styles.details}>
          <Text style={styles.hint}>
            {`${check.finishedAt ? `${new Date(check.finishedAt).toLocaleString()}, ` : ''}${
              check.branch ? `${check.branch} at` : 'commit'
            } ${check.headSha.slice(0, 7)}`}
          </Text>
          {check.qaRunId ? (
            <QaRunVideoButton
              projectId={check.projectId}
              runId={check.qaRunId}
              title="readiness check"
            />
          ) : null}
          {check.checks.map((c) => (
            <View key={c.id}>
              <Text style={styles.text}>
                {`${QA_READINESS_CHECK_LABELS[c.id]}: ${CHECK_STATUS[c.status]}`}
              </Text>
              <Text style={styles.hint}>{c.detail}</Text>
              {c.nextStep ? <Text style={styles.detail}>{c.nextStep}</Text> : null}
            </View>
          ))}
          {check.screens.length > 0 ? (
            <Text style={styles.detail}>Screens the QA agent opened</Text>
          ) : null}
          {check.screens.map((screen) => (
            <ScreenRow key={screen.route} screen={screen} check={check} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ScreenRow({ screen, check }: { screen: QaReadinessScreen; check: QaReadinessCheck }) {
  const [open, setOpen] = useState(false);
  const { name, screenshotArtifactId: id } = screen;
  const screenshots = useMemo(
    () =>
      id
        ? [
            {
              id,
              filename: `${name}.png`,
              contentType: 'image/png',
              contentPath: `/projects/${encodeURIComponent(check.projectId)}/qa/readiness/${encodeURIComponent(check.id)}/screenshots/${encodeURIComponent(id)}`,
            },
          ]
        : [],
    [id, name, check.projectId, check.id],
  );
  return (
    <View>
      <Text style={styles.text}>{`${name} (${screen.route})`}</Text>
      <Text
        style={
          screen.loaded && (screen.hasData || screen.emptyByDesign) ? styles.hint : styles.warning
        }
      >
        {qaScreenLine(screen)}
      </Text>
      {id ? (
        <Link
          label={open ? 'Hide screenshot' : 'Show screenshot'}
          accessibilityLabel={`${open ? 'Hide' : 'Show'} the screenshot of ${name}`}
          expanded={open}
          onPress={() => setOpen(!open)}
        />
      ) : null}
      {open ? <QaScreenshotGallery sessionId={check.id} screenshots={screenshots} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 14,
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
  },
  step: { flexDirection: 'row', gap: 8 },
  grow: { flex: 1, minWidth: 0 },
  text: { fontSize: 13, color: colors.gray200 },
  state: { fontSize: 12, color: colors.gray400 },
  hint: { fontSize: 12, color: colors.gray500 },
  detail: { fontSize: 12, color: colors.gray400, marginTop: 2 },
  warning: { fontSize: 12, color: colors.amber400 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8 },
  next: {
    padding: 10,
    gap: 2,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  button: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 8,
    backgroundColor: colors.emerald700,
  },
  buttonQuiet: { backgroundColor: colors.gray700 },
  buttonText: { fontSize: 13, color: colors.white, fontWeight: '600' },
  links: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 16 },
  linkRow: { alignSelf: 'flex-start', paddingVertical: 8 },
  link: { fontSize: 13, color: colors.blue400 },
  details: { gap: 8, paddingLeft: 8 },
  disabled: { opacity: 0.4 },
  error: { fontSize: 12, color: colors.red400, marginTop: 6 },
});
