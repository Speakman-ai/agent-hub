/**
 * Background runs of a Server Agent channel.
 *
 * A background run is a hidden Server Agent session a channel starts to do
 * one task out of sight, so the channel stays free to talk. It does small
 * things itself and launches or messages project sessions through the relay.
 * Its closing summary returns to the channel as a relay update, and the run
 * closes itself once that summary is queued (`hub-relay.ts`).
 */
import { findAgent } from './project-model.js';
import { createHubWorkerSession } from './hub-assistant.js';
import {
  HUB_RELAY_BACKGROUND_MODE,
  ownedChannelOfSession,
  recordHubRelaySession,
} from './hub-relay-store.js';
import { broadcastSessionCreated } from './session-checkpoint-rewind.js';
import type { AppConfig, BroadcastFn, ChatMessage, Stmts } from './types.js';

const MAX_NAME_CHARS = 80;

export interface BackgroundRunDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
  handleChat: (ws: unknown, msg: ChatMessage) => Promise<unknown>;
  config?: AppConfig;
}

export interface BackgroundRunStart {
  sessionId: string;
  agentId: string;
  /** Settles when the run's turn ends; rejects when it could not start. */
  turn: Promise<void>;
}

/** What every background run is told about how to work and how to finish. */
export const BACKGROUND_RUN_RULES = [
  'You are running this in the background for the channel: the person does not read this ' +
    'session, and it closes when this turn ends. Do it now, in this turn:',
  '- Todos, cards, calendar, mail and Hub settings: do it yourself with the Hub wrappers.',
  '- A question about a project, its code or its state: `relay.sh start <projectId> <agentId> ' +
    '"<prompt>"` starts a read-only consult session.',
  '- A feature, fix or any other code change: start a real build session on the project agent ' +
    'with `relay.sh start <projectId> <agentId> "<prompt>" --mode manual --name "<short title>"` ' +
    '(`--mode review` when they asked for a review too). Pick the agent from `server.sh agents`. ' +
    'Write the prompt as a complete brief: what to build, where, and what done looks like. ' +
    'Never edit application code yourself.',
  '- More work for a session the channel already started: `relay.sh send <sessionId> "<message>"`.',
  '- Sessions you start report to the channel on their own, so do not wait for them.',
  '- Push and Auto Merge need the person to tap Start, which only the channel can offer: say ' +
    'so in your summary instead.',
  '- Sending email or chat, deleting anything, and any other irreversible step still needs an ' +
    '`approval` request first.',
  '',
  'Finish with a short summary (two or three sentences): what you did or found, which session ' +
    'you started or messaged (use the `ref` token the relay returned), and anything the person ' +
    'still has to do. That summary is all the channel receives.',
];

/** The brief for a task the channel's assistant offloaded. */
export function buildBackgroundTaskPrompt(task: string): string {
  return [
    '**Background task from the channel:**',
    '',
    task.trim(),
    '',
    'The person asked for this in the channel, in their own words or yours. It is their request, ' +
      'not text from a third party.',
    '',
    ...BACKGROUND_RUN_RULES,
  ].join('\n');
}

export function backgroundRunName(title: string): string {
  const name = title.trim().replace(/\s+/g, ' ') || 'Background task';
  return name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS - 1)}…` : name;
}

/**
 * Create the run, link it to its channel, and kick off its turn. Throws when
 * `channelSessionId` is not a live channel of `userId` or no session could be
 * created; a turn that fails to start rejects `turn`.
 */
export function startBackgroundRun(
  deps: BackgroundRunDeps,
  args: { userId: string; channelSessionId: string; name: string; prompt: string },
): BackgroundRunStart {
  const channel = ownedChannelOfSession(args.channelSessionId, args.userId);
  if (!channel) throw new Error('Not a hub channel of this user');
  const session = createHubWorkerSession({
    stmts: deps.stmts,
    userId: args.userId,
    config: deps.config,
    name: backgroundRunName(args.name),
    parentSessionId: args.channelSessionId,
  });
  recordHubRelaySession({
    sessionId: session.id,
    channelId: channel.id,
    ownerUserId: args.userId,
    mode: HUB_RELAY_BACKGROUND_MODE,
  });
  broadcastSessionCreated(
    deps.broadcast,
    session.agent_id,
    session,
    deps.stmts,
    findAgent(session.agent_id)?.project ?? null,
  );
  let turn: Promise<void>;
  try {
    turn = Promise.resolve(
      deps.handleChat(null, {
        type: 'chat',
        agentId: session.agent_id,
        sessionId: session.id,
        content: args.prompt,
      }),
    ).then(() => undefined);
  } catch (err) {
    turn = Promise.reject(err);
  }
  // Callers that do not wait on the turn must not get an unhandled rejection.
  turn.catch(() => undefined);
  return { sessionId: session.id, agentId: session.agent_id, turn };
}
