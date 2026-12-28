/**
 * Imported before anything that reads settings: a second Hub forgets the live
 * Hub's settings it inherited, so no module can act on them.
 */
import { dropLiveHubSettings, secondaryHubReason } from './second-hub.js';

const reason = secondaryHubReason();
/** Names only, never values. */
export const droppedLiveHubSettings: readonly string[] = reason
  ? dropLiveHubSettings(process.env)
  : [];
