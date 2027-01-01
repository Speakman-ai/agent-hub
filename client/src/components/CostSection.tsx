import type { ReactNode } from 'react';

/** A box of the Costs and revenue page. */
export function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section
      className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/40 p-4"
      data-testid={testId}
    >
      <h3 className="text-sm font-medium text-gray-200">{title}</h3>
      {children}
    </section>
  );
}

export function Row({
  title,
  hint,
  value,
  testId,
}: {
  title: string;
  hint?: string;
  value: string;
  testId?: string;
}) {
  return (
    <li className="flex items-baseline justify-between gap-3 text-sm">
      <span className="min-w-0 break-words text-gray-200">
        {title}
        {hint && <span className="block text-xs text-gray-500">{hint}</span>}
      </span>
      <span className="shrink-0 tabular-nums text-gray-200" data-testid={testId}>
        {value}
      </span>
    </li>
  );
}
