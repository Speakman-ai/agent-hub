import React, { useState } from 'react';
import { Alert, Linking, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { productionDomainSourceFrom, useProductionDomain } from '@shared/hooks/useProductionDomain';
import {
  DOMAIN_COPY,
  DOMAIN_STATE_VIEW,
  PRODUCTION_DOMAIN_POLL_MS,
  domainHasEnded,
  domainNote,
  domainRequestNote,
  removeDomainConfirm,
  type DnsRecordWire,
  type ProductionDomainWire,
} from '@shared/utils/productionDomain';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = productionDomainSourceFrom(api);

const TONE = { ok: colors.emerald400, busy: colors.amber400, error: colors.red400 };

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

const Records = ({ records }: { records: DnsRecordWire[] }) => (
  <>
    {records.map((r) => (
      <Text key={`${r.type} ${r.value}`} style={styles.record} selectable>
        {r.type} {r.name} {r.value}
      </Text>
    ))}
  </>
);

const Found = ({ ok }: { ok: boolean }) => (
  <Text style={ok ? styles.good : styles.warn}>
    {ok ? DOMAIN_COPY.recordOk : DOMAIN_COPY.recordMissing}
  </Text>
);

function Domain({
  domain: d,
  locked,
  onSet,
  onRemove,
  onCheck,
}: {
  domain: ProductionDomainWire;
  locked: boolean;
  onSet: () => void;
  onRemove: () => void;
  onCheck: () => void;
}) {
  const ended = domainHasEnded(d.state);
  const view = DOMAIN_STATE_VIEW[d.state];
  const note = domainNote(d);
  const askToRemove = () => {
    const confirm = removeDomainConfirm(d.hostname);
    Alert.alert(confirm.title, confirm.message, [
      { text: 'Cancel', style: 'cancel' },
      { text: confirm.action, style: 'destructive', onPress: onRemove },
    ]);
  };
  return (
    <View style={styles.item} testID={`domain-item-${d.hostname}`}>
      <View style={styles.row}>
        <Text style={styles.title}>{d.hostname}</Text>
        <Text
          style={[styles.state, { color: TONE[view.tone] }]}
          testID={`domain-state-${d.hostname}`}
        >
          {view.label}
        </Text>
      </View>
      {note ? <Text style={styles.text}>{note}</Text> : null}
      {!ended ? (
        <>
          <Text style={styles.text}>
            {d.state === 'live' ? DOMAIN_COPY.recordsLive : DOMAIN_COPY.records}
          </Text>
          {d.names.map((n) => (
            <View key={n.hostname} style={styles.name} testID={`domain-name-${n.hostname}`}>
              <Text style={styles.text}>
                {n.hostname} <Found ok={n.ok} />
                {n.redirects ? ` ${DOMAIN_COPY.optional} ${d.hostname}.` : ''}
              </Text>
              <Records records={n.records} />
              {n.alternative ? (
                <>
                  <Text style={styles.hint}>{DOMAIN_COPY.alternative}</Text>
                  <Records records={[n.alternative]} />
                </>
              ) : null}
              {n.detail ? <Text style={styles.warn}>{n.detail}</Text> : null}
            </View>
          ))}
          {d.otherRecords.length ? (
            <View style={styles.name} testID={`domain-records-${d.hostname}`}>
              <Text style={styles.text}>{DOMAIN_COPY.otherRecords}</Text>
              {d.otherRecords.map((r) => (
                <View key={`${r.type} ${r.name} ${r.value}`}>
                  <Text style={styles.text}>
                    {r.purpose} <Found ok={r.ok} />
                  </Text>
                  <Records records={[r]} />
                  {r.detail ? <Text style={styles.warn}>{r.detail}</Text> : null}
                </View>
              ))}
            </View>
          ) : null}
        </>
      ) : null}
      <View style={styles.actions}>
        <Button
          label={ended ? DOMAIN_COPY.retry : DOMAIN_COPY.check}
          testID={`domain-check-${d.hostname}`}
          disabled={locked}
          onPress={ended ? onSet : onCheck}
        />
        <Button
          label={DOMAIN_COPY.remove}
          testID={`domain-remove-${d.hostname}`}
          disabled={locked}
          onPress={askToRemove}
        />
      </View>
    </View>
  );
}

/**
 * Where people reach the production app, and its custom domain, as in the web
 * settings. Renders nothing for a project created without the self-running option.
 */
export default function ProductionDomainSection({
  project,
  revision,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const s = useProductionDomain(source, project, revision);
  const [typed, setTyped] = useState('');
  useVisibleIntervalRefresh(s.reload, PRODUCTION_DOMAIN_POLL_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { data } = s;
  const note = data && domainRequestNote(data.request);
  const submit = async () => {
    if (await s.set(typed.trim())) setTyped('');
  };
  return (
    <View style={styles.section} testID="production-domain">
      <Text style={styles.heading}>{DOMAIN_COPY.title}</Text>
      <Text style={styles.hint}>{DOMAIN_COPY.intro}</Text>
      {!data && !s.failed ? <Text style={styles.hint}>{DOMAIN_COPY.loading}</Text> : null}
      {!data && s.failed ? (
        <>
          <Text style={styles.problem}>{DOMAIN_COPY.loadFailed}</Text>
          <Button
            label={DOMAIN_COPY.retry}
            testID="domain-reload"
            onPress={() => void s.reload()}
          />
        </>
      ) : null}
      {data?.problem ? (
        <Text style={styles.warn} testID="domain-problem">
          {data.problem}
        </Text>
      ) : null}
      {data?.address ? (
        <View testID="domain-address">
          <Text style={styles.text}>
            {DOMAIN_COPY.builtIn}:{' '}
            <Text
              style={styles.link}
              accessibilityRole="link"
              onPress={() => void Linking.openURL(data.address!.url).catch(() => {})}
            >
              {data.address.url}
            </Text>
          </Text>
          {data.address.redirectsTo ? (
            <Text style={styles.text}>
              {DOMAIN_COPY.redirects} {data.address.redirectsTo}
            </Text>
          ) : null}
        </View>
      ) : null}
      {note ? (
        <Text style={styles.warn} testID="domain-request">
          {note}
        </Text>
      ) : null}
      {data?.address ? (
        <>
          <Text style={styles.title}>{DOMAIN_COPY.custom}</Text>
          <Text style={styles.hint}>{DOMAIN_COPY.customHint}</Text>
          {!data.canChange ? (
            <Text style={styles.warn} testID="domain-read-only">
              {DOMAIN_COPY.readOnly}
            </Text>
          ) : null}
          {data.domains.map((d) => (
            <Domain
              key={d.hostname}
              domain={d}
              locked={s.locked}
              onSet={() => void s.set(d.hostname)}
              onRemove={() => void s.remove(d.hostname)}
              onCheck={() => void s.check()}
            />
          ))}
          <TextInput
            value={typed}
            onChangeText={setTyped}
            editable={!s.locked}
            placeholder={DOMAIN_COPY.placeholder}
            placeholderTextColor={colors.gray500}
            accessibilityLabel={DOMAIN_COPY.input}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            testID="domain-input"
            style={styles.input}
          />
          <Button
            primary
            label={data.domains.length ? DOMAIN_COPY.change : DOMAIN_COPY.add}
            testID="domain-save"
            disabled={s.locked || !typed.trim()}
            onPress={() => void submit()}
          />
          {s.problem ? (
            <Text style={styles.problem} testID="domain-failed">
              {DOMAIN_COPY.failed} {s.problem}
            </Text>
          ) : null}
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
  name: { gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  title: { fontSize: 14, color: colors.gray200, flexShrink: 1 },
  state: { fontSize: 12, fontWeight: '600' },
  text: { fontSize: 12, color: colors.gray300 },
  record: { fontSize: 12, color: colors.white, fontFamily: 'monospace' },
  hint: { fontSize: 12, color: colors.gray500 },
  link: { color: colors.sky300, textDecorationLine: 'underline' },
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
