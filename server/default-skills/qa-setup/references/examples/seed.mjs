// The records QA needs, on an empty or a restored database. `npm run db:seed`
// runs it after the migrations. It goes through the app's own services, so
// passwords are hashed and states are the ones the app itself would produce.
// Another run adds nothing twice, and puts dates and states back.
import { invoices, scans, users } from '../src/services.mjs';

// Not NODE_ENV: a preview stack may well run the production build.
if (process.env.ALLOW_TEST_DATA !== '1') {
  throw new Error('Test data is only for test environments. Set ALLOW_TEST_DATA=1 there.');
}
const password = process.env.QA_ADMIN_PASSWORD;
if (!password) throw new Error('QA_ADMIN_PASSWORD is not set, so QA could not sign in.');

const days = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000);

// The login does not exist in a production copy, or has another password there.
const email = 'qa-admin@example.com';
const admin = (await users.findByEmail(email)) ?? (await users.create({ email, role: 'admin' }));
await users.setPassword(admin.id, password);

async function invoice(number, fields) {
  const existing = await invoices.findByNumber(number);
  if (existing) await invoices.update(existing.id, fields);
  else await invoices.create({ number, ownerId: admin.id, ...fields });
}
// Relative to today, and well past the 30 days that make an invoice overdue.
await invoice('QA-OVERDUE', { customer: 'Zoë O’Brien-Vandenberghe & Sons', dueAt: days(-45) });
await invoice('QA-OPEN', { customer: 'Acme', dueAt: days(14), note: null });

// Only a background job finishes a scan, so call what that job calls.
const scan = async (name) =>
  (await scans.findByName(name)) ??
  (await scans.create({ name, ownerId: admin.id, runAt: days(1) }));
const finished = await scan('QA finished scan');
if (finished.status !== 'finished') await scans.finish(finished.id, { findings: 3 });

// Due tomorrow, so no worker picks it up before QA has looked at it. Rescheduling
// makes it wait again when one did.
const waiting = await scan('QA waiting scan');
await scans.reschedule(waiting.id, days(1));
