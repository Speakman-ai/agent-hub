/** One answer with everything the Web address settings can show, for both clients' tests. */
import type { ProductionDomainResponse } from './productionDomain.js';

export function productionDomainExample(): ProductionDomainResponse {
  const target = 'shop.example-apps.com';
  return {
    address: { url: `https://${target}`, redirectsTo: 'https://example.com' },
    problem: 'The edge is silent.',
    domains: [
      {
        ...{ hostname: 'example.com', state: 'live', detail: null, checkedAt: 1 },
        names: [
          {
            ...{ hostname: 'example.com', redirects: false, ok: true, detail: null },
            records: [{ type: 'A', name: 'example.com', value: '203.0.113.10' }],
            alternative: { type: 'CNAME', name: 'example.com', value: target },
          },
          {
            ...{ hostname: 'www.example.com', redirects: true, ok: false },
            detail: 'There is no record for www.example.com yet.',
            records: [{ type: 'CNAME', name: 'www.example.com', value: target }],
            alternative: null,
          },
        ],
        otherRecords: [
          {
            ...{ type: 'TXT', name: 'k.example.com', value: 'p=abc', purpose: 'Email' },
            ...{ ok: false, detail: 'There is no TXT record yet.' },
          },
        ],
      },
      {
        ...{ hostname: 'example.org', state: 'moved_away', checkedAt: 1 },
        ...{ detail: 'It is not served any more.', otherRecords: [] },
        // Says the same, and is not shown for a domain that has ended.
        names: [
          {
            ...{ hostname: 'example.org', redirects: false, ok: false },
            ...{ detail: 'It is not served any more.', records: [], alternative: null },
          },
        ],
      },
    ],
    request: {
      ...{ action: 'set', hostname: 'example.net', askedBy: 'Dev' },
      ...{ state: 'waiting', detail: null, createdAt: 1 },
    },
    canChange: true,
  };
}

/** What each client has to show of it, by test id. */
export const PRODUCTION_DOMAIN_EXAMPLE_TEXTS: ReadonlyArray<[id: string, texts: string[]]> = [
  ['domain-address', ['https://shop.example-apps.com', 'https://example.com']],
  ['domain-problem', ['The edge is silent.']],
  ['domain-request', ['Dev asked to use example.net. It waits for a person to allow it']],
  ['domain-state-example.com', ['Live']],
  ['domain-item-example.com', ['Keep these DNS records']],
  ['domain-name-example.com', ['A', '203.0.113.10', 'ALIAS', 'shop.example-apps.com', 'Found']],
  ['domain-name-www.example.com', ['CNAME', 'There is no record for www', 'Optional', 'Not found']],
  ['domain-records-example.com', ['Email', 'TXT', 'k.example.com', 'p=abc', 'no TXT record yet']],
  ['domain-state-example.org', ['No longer points here']],
  ['domain-item-example.org', ['It is not served any more.']],
];
