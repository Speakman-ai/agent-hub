/** What the product owner planned last and why, and whether an earlier epic did its job. */
import { registerReportSection, reportList } from './operations-report-registry.js';
import { readProductRuns } from './product-owner.js';
import { viewRoute } from '../shared/utils/operationsReport.js';
import {
  PRODUCT_OWNER_COPY,
  PRODUCT_RUN_LABELS,
  epicReviewText,
  productCaseParts,
} from '../shared/utils/productOwner.js';

const PART_MAX = 600;

const clipped = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > PART_MAX ? `${line.slice(0, PART_MAX - 3).trimEnd()}...` : line;
};

registerReportSection({
  key: 'product_owner',
  title: PRODUCT_OWNER_COPY.title,
  order: 75,
  read({ project, from, to }) {
    const runs = readProductRuns(project.id);
    const [newest] = runs;
    if (!newest) return null;
    const planned = runs.find((run) => run.case || run.state === 'nothing_to_do');
    const judged = runs
      .flatMap((run) => run.result ?? [])
      .sort((a, b) => b.judgedAt.localeCompare(a.judgedAt))[0];
    const name = planned?.epicName ? `"${planned.epicName}"` : 'An epic that no longer exists';
    const nothing = planned?.state === 'nothing_to_do';
    const status = planned && `${PRODUCT_RUN_LABELS[planned.state]}${nothing ? '' : `: ${name}`}.`;
    const inPeriod = (at: string) => Date.parse(at) >= from && Date.parse(at) < to;
    return {
      facts: [
        ...(status ? [`Product owner: ${status}`] : []),
        ...(judged && inPeriod(judged.judgedAt) ? [epicReviewText(judged)] : []),
      ],
      lists: [
        ...reportList(
          'Planned last',
          planned
            ? [
                {
                  title: status!,
                  at: planned.createdAt,
                  ...(nothing && planned.reason && { detail: clipped(planned.reason) }),
                  ...(planned.epicName && {
                    route: viewRoute(`epic:${project.id}:${planned.epicId}`),
                  }),
                },
                ...(planned.case ? productCaseParts(planned.case) : []).map((part) => ({
                  title: part.label,
                  detail: clipped(part.text),
                })),
              ]
            : [],
        ),
        ...reportList(
          'Result of an earlier epic',
          judged ? [{ title: epicReviewText(judged), at: judged.judgedAt }] : [],
        ),
      ],
      // Otherwise the plan above would look like its latest word.
      notes: newest === planned ? [] : [`Its latest run: ${PRODUCT_RUN_LABELS[newest.state]}.`],
    };
  },
});
