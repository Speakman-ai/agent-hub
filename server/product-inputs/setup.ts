/** What of the project's setup is missing or failing. */
import { registerProductInput } from '../product-owner-input-registry.js';
import { readSetupStatus } from '../project-setup-status.js';
import type { SetupStatusItem } from '../../shared/utils/setupStatus.js';

registerProductInput<SetupStatusItem[]>({
  key: 'setup',
  title: 'Setup of the project',
  order: 20,
  read: async ({ project, deps }) => (await readSetupStatus(deps, project)) ?? [],
  render: (rows) => {
    const open = rows.filter((r) => r.state === 'failing' || r.state === 'missing');
    if (open.length === 0) return 'Everything the project needs is set up.';
    return open.map((r) => `- \`${r.id}\` is ${r.state}: ${r.label}. ${r.reason}`).join('\n');
  },
});
