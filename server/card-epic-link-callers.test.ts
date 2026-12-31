/** Server code that files its own cards links them to an epic the way the board does. */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { expect, it } from 'vitest';

it('cards are linked to an epic only through linkCardToEpic', () => {
  const serverDir = import.meta.dirname;
  const offenders = readdirSync(serverDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .filter((f) => !/(^|[\\/])(node_modules|test)[\\/]/.test(f))
    .filter((f) => f !== path.join('routes', 'board.ts'))
    .filter((f) =>
      /updateKanbanCardEpic\s*\.run/.test(readFileSync(path.join(serverDir, f), 'utf8')),
    );
  expect(
    offenders,
    'updateKanbanCardEpic leaves the card outside every phase; call linkCardToEpic from routes/board.ts',
  ).toEqual([]);
});
