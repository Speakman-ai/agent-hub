/**
 * Keeps an extension page's status line current. The page asks the service
 * worker once, then follows the `connection-state` messages the worker sends
 * on every change (a welcome after sign-in, a drop, a retry), so a handshake
 * that finishes after the page rendered still shows up.
 */
import type { HubConnectionState } from './hub-connection.js';
import type { ConnectionStateMessage, StateReply } from './messages.js';

export interface RuntimeLike {
  sendMessage(msg: unknown): Promise<unknown>;
  onMessage: {
    addListener(fn: (msg: unknown) => void): void;
    removeListener(fn: (msg: unknown) => void): void;
  };
}

export function watchConnection(
  runtime: RuntimeLike,
  render: (state: HubConnectionState) => void,
): { initial: Promise<StateReply>; stop(): void } {
  let latestPushed: HubConnectionState | null = null;
  const onMessage = (msg: unknown) => {
    const m = msg as Partial<ConnectionStateMessage> | null;
    if (m?.type !== 'connection-state' || !m.state) return;
    latestPushed = m.state;
    render(m.state);
  };
  runtime.onMessage.addListener(onMessage);
  const initial = (runtime.sendMessage({ type: 'get-state' }) as Promise<StateReply>).then((r) => {
    // A push that raced the reply is newer than it.
    if (!latestPushed) render(r.connection);
    return r;
  });
  return { initial, stop: () => runtime.onMessage.removeListener(onMessage) };
}

/** The worker's side: tell any open page. No page open is not an error. */
export function publishConnectionState(
  runtime: Pick<RuntimeLike, 'sendMessage'>,
  state: HubConnectionState,
): void {
  const msg: ConnectionStateMessage = { type: 'connection-state', state };
  void runtime.sendMessage(msg).catch(() => {});
}
