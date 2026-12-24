import type { Server } from 'http';

/**
 * Must equal the default of `alb_idle_timeout` in ops/terraform/variables.tf.
 * Terraform renders the actual value as AGENT_HUB_ALB_IDLE_TIMEOUT_SECONDS;
 * this covers hosts whose env does not carry it.
 */
export const DEFAULT_ALB_IDLE_TIMEOUT_SECONDS = 300;

/** Upper bound AWS accepts for an ALB idle timeout. */
export const MAX_ALB_IDLE_TIMEOUT_SECONDS = 4000;

export const KEEP_ALIVE_MARGIN_SECONDS = 10;

export function resolveAlbIdleTimeoutSeconds(raw: unknown): number {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_ALB_IDLE_TIMEOUT_SECONDS
    ? n
    : DEFAULT_ALB_IDLE_TIMEOUT_SECONDS;
}

export function keepAliveTimeoutMsFor(albIdleTimeoutSeconds: number): number {
  return (albIdleTimeoutSeconds + KEEP_ALIVE_MARGIN_SECONDS) * 1000;
}

/**
 * Keep idle connections open longer than the load balancer does, so the load
 * balancer is always the side that closes them. With Node's 5s default it can
 * send a request on a connection the Hub is closing, and the client gets a 502.
 *
 * Call before `listen()`: Node reads the value per connection. `headersTimeout`
 * stays at its default because Node starts that clock when a request begins,
 * not while a reused connection sits idle.
 */
export function applyKeepAliveTimeout(server: Server, albIdleTimeoutSeconds: number): void {
  server.keepAliveTimeout = keepAliveTimeoutMsFor(albIdleTimeoutSeconds);
}
