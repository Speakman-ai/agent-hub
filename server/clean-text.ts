/** Text of the Hub's own objects, for a report or a record that is kept. */
import { SECRET_FORMATS } from './logs/log-redaction.js';
import { getUserByUsername } from './users-store.js';

const EMAIL_ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Titles are typed by people and agents, so an address or a key can be in one. */
export const cleanText = (text: string): string =>
  SECRET_FORMATS.reduce((t, format) => t.replace(format, '[removed]'), text).replace(
    EMAIL_ADDRESS,
    // People of this Hub are known by theirs.
    (address) => (getUserByUsername(address) ? address : '[address]'),
  );
