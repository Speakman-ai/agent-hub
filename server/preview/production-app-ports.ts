/**
 * Where the edge reaches an app: one port per app on its host's private address.
 * The Hub counts the ports up over all hosts and starts, and does not take one again
 * until the range is used up (`production-edge-store.ts`): an edge that has not heard
 * of a change yet finds nothing at an old address, never another app. Terraform opens this range from the edge to the hosts and to nothing
 * else (`ops/terraform/production-edge.tf`; `production-edge-terraform.test.ts`
 * compares the two). Shared by the Hub and the agent bundle: no Hub imports.
 */
import { isIPv4 } from 'net';

export const APP_PORT_RANGE = { from: 20000, to: 29999 } as const;

export const isAppPort = (port: unknown): port is number =>
  Number.isInteger(port) &&
  (port as number) >= APP_PORT_RANGE.from &&
  (port as number) <= APP_PORT_RANGE.to;

/** An address inside a VPC, and not loopback or instance metadata. */
export function isPrivateHostAddress(address: unknown): address is string {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
