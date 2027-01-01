/** Open security findings. The cards of the critical and high ones have to be planned first. */
import { registerProductInput } from '../product-owner-input-registry.js';
import { openFindingWork, type FindingWork } from '../security-findings.js';
import { durationText } from '../../shared/utils/operationsReport.js';
import { tabLabel, type SecurityCategory } from '../../shared/utils/securityScanner.js';
import { cardsNobodyWorksOn } from './signals.js';

const SHOWN = 30;

registerProductInput<{ open: FindingWork[]; waiting: Set<string> }>({
  key: 'security_findings',
  title: 'Open security findings',
  order: 15,
  read: ({ project }) => ({
    open: openFindingWork(project.id),
    waiting: new Set(cardsNobodyWorksOn(project.id)),
  }),
  render: ({ open, waiting }, { now }) => {
    if (open.length === 0) return 'None.';
    const lines = open.slice(0, SHOWN).map((f) => {
      const card = f.card_id
        ? f.fix_standing
          ? `, not work for this epic. ${f.fix_note}`
          : waiting.has(f.card_id)
            ? `, card \`${f.card_id}\` has to be in this epic`
            : f.agent_fixes
              ? ', somebody works on it already'
              : ', only a person can repair it'
        : '';
      return `- ${f.severity}, ${tabLabel(f.category as SecurityCategory)}, open for ${durationText(now - f.opened_at)}${card}: ${f.title}`;
    });
    const more = open.length - lines.length;
    return [...lines, ...(more > 0 ? [`- and ${more} more`] : [])].join('\n');
  },
});
