import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { productionEmailSourceFrom, useProductionEmail } from '@shared/hooks/useProductionEmail';
import {
  ANNOUNCEMENT_STATE_VIEW,
  EMAIL_COPY,
  EMAIL_STATE_VIEW,
  PRODUCTION_EMAIL_POLL_MS,
  announcementCount,
  emailFacts,
  mailKindLabel,
  messageLabel,
  type AnnouncementWire,
  type ProductionEmailResponse,
} from '@shared/utils/productionEmail';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = productionEmailSourceFrom(api);

const TONE = { ok: colors.emerald400, busy: colors.amber400, error: colors.red400 };
const time = (at: number) => new Date(at).toLocaleString();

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

function SenderDomain({ domain: d }: { domain: NonNullable<ProductionEmailResponse['domain']> }) {
  return (
    <View style={styles.item} testID="email-domain">
      <Text style={styles.title}>
        {EMAIL_COPY.domain}: {d.hostname}
      </Text>
      <Text style={styles.text}>
        {d.ready ? `${EMAIL_COPY.domainReady} ${d.hostname}.` : EMAIL_COPY.domainWaiting}
      </Text>
      {d.detail ? <Text style={styles.warn}>{d.detail}</Text> : null}
      {d.records.map((r) => (
        <View key={`${r.type} ${r.name} ${r.value}`}>
          <Text style={styles.text}>
            {r.purpose}{' '}
            <Text style={r.ok ? styles.good : styles.warn}>
              {r.ok ? EMAIL_COPY.recordOk : EMAIL_COPY.recordMissing}
            </Text>
          </Text>
          <Text style={styles.record} selectable>
            {r.type} {r.name} {r.value}
          </Text>
          {!r.ok && r.detail ? <Text style={styles.warn}>{r.detail}</Text> : null}
        </View>
      ))}
    </View>
  );
}

function Announcement({
  announcement: a,
  locked,
  onAnswer,
}: {
  announcement: AnnouncementWire;
  locked: boolean;
  onAnswer: (allow: boolean) => void;
}) {
  const view = ANNOUNCEMENT_STATE_VIEW[a.state];
  return (
    <View style={styles.item} testID={`announcement-${a.id}`}>
      <View style={styles.row}>
        <Text style={styles.title}>{a.subject}</Text>
        <Text style={[styles.state, { color: TONE[view.tone] }]}>{view.label}</Text>
      </View>
      <Text style={styles.text}>
        {announcementCount(a)} {`Asked for by ${a.askedBy}, ${time(a.createdAt)}.`}
      </Text>
      {a.text ? <Text style={styles.body}>{a.text}</Text> : null}
      {a.detail ? <Text style={styles.warn}>{a.detail}</Text> : null}
      {a.state === 'waiting' ? (
        <View style={styles.actions}>
          <Button
            primary
            label={EMAIL_COPY.allow}
            testID={`announcement-allow-${a.id}`}
            disabled={locked}
            onPress={() => onAnswer(true)}
          />
          <Button
            label={EMAIL_COPY.deny}
            testID={`announcement-deny-${a.id}`}
            disabled={locked}
            onPress={() => onAnswer(false)}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * What the production app mails, its announcements that wait for a person, and the mail
 * of test environments, as in the web settings. Renders nothing for a project created
 * without the self-running option.
 */
export default function ProductionEmailSection({
  project,
  revision,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const s = useProductionEmail(source, project, revision);
  useVisibleIntervalRefresh(s.reload, PRODUCTION_EMAIL_POLL_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { data } = s;
  const view = data && EMAIL_STATE_VIEW[data.state];
  return (
    <View style={styles.section} testID="production-email">
      <Text style={styles.heading}>{EMAIL_COPY.title}</Text>
      <Text style={styles.hint}>{EMAIL_COPY.intro}</Text>
      {!data && !s.failed ? <Text style={styles.hint}>{EMAIL_COPY.loading}</Text> : null}
      {!data && s.failed ? (
        <>
          <Text style={styles.problem}>{EMAIL_COPY.loadFailed}</Text>
          <Button label={EMAIL_COPY.retry} testID="email-reload" onPress={() => void s.reload()} />
        </>
      ) : null}
      {data && view ? (
        <>
          <Text style={[styles.state, { color: TONE[view.tone] }]} testID="email-state">
            {view.label}
          </Text>
          {data.detail ? (
            <Text style={styles.text} testID="email-detail">
              {data.detail}
            </Text>
          ) : null}
          {emailFacts(data).map((f) => (
            <Text key={f.id} style={styles.text} testID={`email-fact-${f.id}`}>
              {f.label}: <Text style={f.bad ? styles.problem : styles.value}>{f.text}</Text>
            </Text>
          ))}
          {data.stop ? (
            <Button
              primary
              label={EMAIL_COPY.resume}
              testID="email-resume"
              disabled={s.locked}
              onPress={() => void s.resume()}
            />
          ) : null}
          {s.problem ? (
            <Text style={styles.problem} testID="email-failed">
              {EMAIL_COPY.failed} {s.problem}
            </Text>
          ) : null}
          {data.domain ? <SenderDomain domain={data.domain} /> : null}
          {data.today ? (
            <>
              <Text style={styles.title}>{EMAIL_COPY.announcements}</Text>
              {!data.canManage ? (
                <Text style={styles.warn} testID="email-read-only">
                  {EMAIL_COPY.readOnly}
                </Text>
              ) : null}
              {!data.announcements.length ? (
                <Text style={styles.hint}>{EMAIL_COPY.noAnnouncements}</Text>
              ) : null}
              {data.announcements.map((a) => (
                <Announcement
                  key={a.id}
                  announcement={a}
                  locked={s.locked}
                  onAnswer={(allow) => void s.answer(a.id, allow)}
                />
              ))}
              <Text style={styles.title}>{EMAIL_COPY.messages}</Text>
              {!data.messages.length ? (
                <Text style={styles.hint}>{EMAIL_COPY.noMessages}</Text>
              ) : null}
              {data.messages.map((m) => (
                <Text key={m.id} style={styles.text} testID={`email-message-${m.id}`}>
                  {time(m.createdAt)} {mailKindLabel(m.kind)}{' '}
                  <Text style={styles.value}>{m.recipient}</Text> {messageLabel(m.state)}
                  {m.detail ? ` (${m.detail})` : ''}
                </Text>
              ))}
            </>
          ) : null}
          <Text style={styles.title}>{EMAIL_COPY.testMail}</Text>
          <Text style={styles.hint}>{EMAIL_COPY.testMailHint}</Text>
          {!data.testMail.length ? <Text style={styles.hint}>{EMAIL_COPY.noTestMail}</Text> : null}
          {data.testMail.map((m) => (
            <View key={m.id} style={styles.item} testID={`test-mail-${m.id}`}>
              <Text style={styles.text}>
                {m.environment}: <Text style={styles.value}>{m.subject}</Text> {m.recipient}{' '}
                {time(m.createdAt)}
              </Text>
              <Text style={styles.body} selectable>
                {m.text}
              </Text>
            </View>
          ))}
        </>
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
  item: { gap: 6, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  title: { fontSize: 14, color: colors.gray200, flexShrink: 1 },
  state: { fontSize: 12, fontWeight: '600' },
  text: { fontSize: 12, color: colors.gray300 },
  value: { fontSize: 12, color: colors.white },
  body: { fontSize: 12, color: colors.gray200 },
  record: { fontSize: 12, color: colors.white, fontFamily: 'monospace' },
  hint: { fontSize: 12, color: colors.gray500 },
  good: { fontSize: 12, color: colors.emerald400 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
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
