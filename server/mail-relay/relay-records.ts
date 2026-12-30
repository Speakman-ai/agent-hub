import type { RelayDomainReport } from './mail-wire.js';

/** The records whoever owns a domain has to create. */
export function senderRecords(
  hostname: string,
  region: string,
  dkim: { tokens: string[]; zone: string },
): RelayDomainReport['records'] {
  const bounces = `bounces.${hostname}`;
  return [
    ...dkim.tokens.map((token) => ({
      type: 'CNAME' as const,
      name: `${token}._domainkey.${hostname}`,
      value: `${token}.${dkim.zone}`,
      purpose: 'Email: signature (DKIM)',
    })),
    {
      type: 'MX',
      name: bounces,
      value: `10 feedback-smtp.${region}.amazonses.com`,
      purpose: 'Email: where undeliverable mail is reported',
    },
    {
      type: 'TXT',
      name: bounces,
      value: 'v=spf1 include:amazonses.com ~all',
      purpose: 'Email: permitted sender (SPF)',
    },
    {
      type: 'TXT',
      name: `_dmarc.${hostname}`,
      value: 'v=DMARC1; p=none;',
      purpose: 'Email: policy (DMARC). A DMARC record you already have is fine',
    },
  ];
}
