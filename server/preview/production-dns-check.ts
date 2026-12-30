/**
 * Whether the DNS of a custom domain sends visitors to the edge, and what is there
 * instead when it does not. Reads only: Agent Hub never changes anyone's DNS.
 *
 * An answer that could not be had (`certain: false`) is no evidence either way.
 */
import { Resolver } from 'dns/promises';
import { BlockList } from 'net';
import tls from 'tls';
import { registeredDomain, type PublicEdge } from './production-edge-settings.js';
import type { DomainRecord } from './production-domains-store.js';

export interface DnsLookup {
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  resolveCname(name: string): Promise<string[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolveCaa(name: string): Promise<Array<{ issue?: string; [key: string]: unknown }>>;
}

export interface DnsVerdict {
  ok: boolean;
  /** False when a name server did not answer. */
  certain: boolean;
  detail: string | null;
}

/** Public resolvers: the Hub's own network may answer with something else. */
export function publicDns(): DnsLookup {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return resolver as unknown as DnsLookup;
}

const clean = (name: string): string => name.toLowerCase().replace(/\.$/, '');
const right: DnsVerdict = { ok: true, certain: true, detail: null };
const wrong = (detail: string): DnsVerdict => ({ ok: false, certain: true, detail });

/** Empty when there is no such record. Any other failure is thrown. */
async function records<T>(query: Promise<T[]>): Promise<T[]> {
  try {
    return await query;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
    throw err;
  }
}

async function judged(check: () => Promise<DnsVerdict>, name: string): Promise<DnsVerdict> {
  try {
    return await check();
  } catch (err) {
    const code = (err as { code?: string }).code ?? (err as Error).message;
    return {
      ok: false,
      certain: false,
      detail: `The name servers of ${name} did not answer (${code}). It is looked up again.`,
    };
  }
}

function sameAddress(a: string, b: string): boolean {
  const list = new BlockList();
  list.addAddress(a, 'ipv6');
  return list.check(b, 'ipv6');
}

/** Whether the CAA records that count for a name let this authority issue. */
async function caaRefusal(dns: DnsLookup, hostname: string, authority: string) {
  const top = registeredDomain(hostname);
  for (let name = hostname; ; name = name.slice(name.indexOf('.') + 1)) {
    const found = await records(dns.resolveCaa(name));
    if (found.length) {
      const issuers = found.flatMap((r) => (typeof r.issue === 'string' ? [r.issue] : []));
      const allowed = issuers.some((i) => i.split(';')[0]!.trim().toLowerCase() === authority);
      return issuers.length && !allowed
        ? `A CAA record of ${name} allows certificates only from ${issuers.join(', ') || 'nobody'}. Add one for ${authority}.`
        : null;
    }
    if (name === top || !name.includes('.')) return null;
  }
}

/**
 * `target` is the project's own built-in address. A CNAME to the address of another
 * app is wrong even though it ends at the same machine.
 */
export function checkAddress(
  dns: DnsLookup,
  hostname: string,
  edge: PublicEdge & { target: string; authority: string | null },
): Promise<DnsVerdict> {
  return judged(async () => {
    const [cname] = (await records(dns.resolveCname(hostname))).map(clean);
    const [v4, v6] = await Promise.all([
      records(dns.resolve4(hostname)),
      records(dns.resolve6(hostname)),
    ]);
    const expected = `Expected a CNAME record to ${edge.target}, or an A record with ${edge.ipv4}.`;
    if (cname && cname !== edge.target && cname.endsWith(`.${edge.appsBase}`)) {
      return wrong(`${hostname} is a CNAME to ${cname}, the address of another app. ${expected}`);
    }
    if (!v4.length && !v6.length) {
      return wrong(
        cname
          ? `${hostname} is a CNAME to ${cname}, which has no address. ${expected}`
          : `There is no record for ${hostname} yet. ${expected}`,
      );
    }
    const strangers = v4.filter((a) => a !== edge.ipv4);
    if (strangers.length || !v4.length) {
      const has = strangers.length ? `points at ${strangers.join(', ')}` : 'has no A record';
      return wrong(`${hostname} ${has}. ${expected}`);
    }
    // The certificate authority and many visitors use IPv6 when there is an address.
    const strangers6 = v6.filter((a) => !edge.ipv6 || !sameAddress(a, edge.ipv6));
    if (strangers6.length) {
      return wrong(
        `The AAAA record of ${hostname} points at ${strangers6.join(', ')}. Remove it${edge.ipv6 ? `, or set it to ${edge.ipv6}` : ''}.`,
      );
    }
    const refusal = edge.authority && (await caaRefusal(dns, hostname, edge.authority));
    return refusal ? wrong(refusal) : right;
  }, hostname);
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

const isDmarc = (value: string): boolean => /^v=DMARC1\s*(;|$)/i.test(value.trim());

/**
 * A policy the domain has already is as good, also one of the domain it belongs to. A
 * second record beside it would make both invalid.
 */
async function checkDmarc(dns: DnsLookup, r: DomainRecord, found: string[]): Promise<DnsVerdict> {
  if (found.length > 1)
    return wrong(`There are ${found.length} DMARC records for ${r.name}. Keep one.`);
  if (found.length === 1) return right;
  const above = `_dmarc.${registeredDomain(r.name.replace(/^_dmarc\./, ''))}`;
  const policies =
    above === r.name
      ? []
      : (await records(dns.resolveTxt(above))).filter((p) => isDmarc(p.join('')));
  return policies.length === 1 ? right : wrong(`There is no DMARC record for ${r.name} yet.`);
}

/** Whether a record another module asked for is there. Others beside it are fine. */
export function checkRecord(dns: DnsLookup, r: DomainRecord): Promise<DnsVerdict> {
  return judged(async () => {
    const found = await (async (): Promise<string[]> => {
      switch (r.type) {
        case 'A':
          return records(dns.resolve4(r.name));
        case 'AAAA':
          return records(dns.resolve6(r.name));
        case 'CNAME':
          return (await records(dns.resolveCname(r.name))).map(clean);
        case 'TXT':
          return (await records(dns.resolveTxt(r.name))).map((parts) => parts.join(''));
        case 'MX':
          return (await records(dns.resolveMx(r.name))).map(
            (m) => `${m.priority} ${clean(m.exchange)}`,
          );
      }
    })();
    if (r.type === 'TXT' && isDmarc(r.value)) return checkDmarc(dns, r, found.filter(isDmarc));
    const want = r.type === 'TXT' ? squash(r.value) : clean(squash(r.value));
    const there = found.some(
      (f) => squash(f) === want || (r.type === 'AAAA' && sameAddress(f, r.value)),
    );
    if (there) return right;
    const shown = found.map((f) => (f.length > 80 ? `${f.slice(0, 80)}…` : f)).join(', ');
    return wrong(
      found.length
        ? `Found ${r.type} ${shown} for ${r.name}.`
        : `There is no ${r.type} record for ${r.name} yet.`,
    );
  }, r.name);
}

/** Null when the edge answers for the name with a certificate browsers trust. */
export function certificateProblem(hostname: string, address: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: address, port: 443, servername: hostname });
    const done = (problem: string | null) => {
      socket.destroy();
      resolve(problem);
    };
    socket.setTimeout(10_000, () => done('the edge did not answer'));
    // Reached only after Node has checked the chain, the dates and the name.
    socket.once('secureConnect', () => done(null));
    socket.once('error', (err) => done(err.message));
  });
}
