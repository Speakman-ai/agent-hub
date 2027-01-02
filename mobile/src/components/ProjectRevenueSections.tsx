import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  REVENUE_COPY,
  compareLines,
  moneyLines,
  otherAccountsText,
  planCountText,
  planTitle,
  readUntilText,
  revenueDayText,
  revenuePeriodText,
  subscriptionLines,
  subscriptionNotes,
  type ProjectRevenueWire,
} from '@shared/utils/projectRevenue';
import { colors } from '../theme/colors';

function Section({
  title,
  testID,
  children,
}: {
  title: string;
  testID: string;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.section} testID={testID}>
      <Text style={styles.heading}>{title}</Text>
      {children}
    </View>
  );
}

function Row({
  label,
  hint,
  value,
  testID,
}: {
  label: string;
  hint?: string;
  value: string;
  testID?: string;
}) {
  return (
    <View>
      <View style={styles.row}>
        <Text style={[styles.text, styles.label]}>{label}</Text>
        <Text style={[styles.text, styles.value]} testID={testID}>
          {value}
        </Text>
      </View>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
    </View>
  );
}

/** The sections of the web page, field for field. Nothing without a Stripe account. */
export default function ProjectRevenueSections({ read }: { read: ProjectRevenueWire }) {
  if (!read.connected) return null;
  const { money, days, subscriptions, plans } = read;
  const otherAccounts = otherAccountsText(read);
  return (
    <>
      <Section title={REVENUE_COPY.compare} testID="revenue-compare">
        <Text style={styles.hint}>{revenuePeriodText(read)}</Text>
        {compareLines(read).map(({ key, ...line }) => (
          <Row key={key} {...line} testID={`revenue-compare-${key}`} />
        ))}
        {read.problem ? (
          <Text style={styles.warn} testID="revenue-problem">
            {read.problem}
          </Text>
        ) : (
          <Text style={styles.hint} testID="revenue-read-until">
            {readUntilText(read)}
          </Text>
        )}
        {read.sharedAccount ? (
          <Text style={styles.warn} testID="revenue-shared">
            {REVENUE_COPY.shared}
          </Text>
        ) : null}
        {otherAccounts ? (
          <Text style={styles.warn} testID="revenue-other-accounts">
            {otherAccounts}
          </Text>
        ) : null}
      </Section>

      {money?.map((m) => (
        <Section
          key={m.currency}
          title={
            money.length > 1
              ? `${REVENUE_COPY.income}, ${m.currency.toUpperCase()}`
              : REVENUE_COPY.income
          }
          testID={`revenue-income-${m.currency}`}
        >
          {moneyLines(m).map(({ key, ...line }) => (
            <Row key={key} {...line} testID={`revenue-${m.currency}-${key}`} />
          ))}
        </Section>
      ))}

      {money ? (
        <Section title={REVENUE_COPY.subscriptions} testID="revenue-subscriptions">
          {subscriptionLines(read).map(({ key, ...line }) => (
            <Row key={key} {...line} testID={`revenue-${key}`} />
          ))}
          {[
            ...(read.subscriptionsProblem ? [read.subscriptionsProblem] : []),
            ...(subscriptions ? subscriptionNotes(subscriptions) : []),
          ].map((note) => (
            <Text key={note} style={styles.hint}>
              {note}
            </Text>
          ))}
        </Section>
      ) : null}

      {plans.length > 0 ? (
        <Section title={REVENUE_COPY.plans} testID="revenue-plans">
          {plans.map((plan) => (
            <Row
              key={plan.priceId}
              label={planTitle(plan)}
              hint={plan.priceId}
              value={planCountText(plan)}
            />
          ))}
        </Section>
      ) : null}

      {days && days.length > 0 ? (
        <Section title={REVENUE_COPY.days} testID="revenue-days">
          <Text style={styles.hint}>{REVENUE_COPY.daysHint}</Text>
          {days.map((d) => (
            <Row key={`${d.day} ${d.currency}`} label={d.day} value={revenueDayText(d)} />
          ))}
        </Section>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  section: {
    padding: 12,
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  heading: { fontSize: 15, fontWeight: '600', color: colors.white },
  row: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  label: { flex: 1 },
  value: { flexShrink: 1, textAlign: 'right' },
  text: { fontSize: 14, color: colors.gray200 },
  hint: { fontSize: 12, color: colors.gray400 },
  warn: { fontSize: 12, color: colors.amber400 },
});
