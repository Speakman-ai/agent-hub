import { extractAskBlocks } from '@shared/utils/extractAskBlocks';
import { extractForwardBlocks } from '@shared/utils/extractForwardBlocks';
import { extractPollerBlocks } from '@shared/utils/sessionPoller';
import { splitUnfinishedModule, type UnfinishedModuleSplit } from '@shared/utils/unfinishedModule';
import { extractCredentialRequestBlocks } from './credentialRequests';

/**
 * Bubble text without interactive card JSON. `SessionTail` renders the
 * complete cards below the bubble; `module` names one still being written.
 */
export function splitModuleBlocks(
  content: string,
  opts: { live?: boolean } = {},
): UnfinishedModuleSplit {
  let text = content;
  if (text.includes('agenthub:')) {
    text = extractCredentialRequestBlocks(text).strippedText;
    text = extractPollerBlocks(text).strippedText;
    text = extractAskBlocks(text).strippedText;
    text = extractForwardBlocks(text).strippedText;
  }
  return splitUnfinishedModule(text, opts);
}
