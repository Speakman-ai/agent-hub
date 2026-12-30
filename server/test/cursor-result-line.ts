/**
 * The last line of a `cursor-agent -p --output-format stream-json` run, in the
 * shape CLI 2026.12.29 writes, with the counts of a run published at
 * https://forum.cursor.com/t/164471. Input far below the cache counts shows that
 * it excludes them.
 */
export const CURSOR_USAGE = {
  inputTokens: 7,
  outputTokens: 548,
  cacheReadTokens: 147695,
  cacheWriteTokens: 39331,
};

export function cursorResultLine(result: string, usage: object | null = CURSOR_USAGE): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    duration_ms: 5234,
    duration_api_ms: 5234,
    is_error: false,
    result,
    session_id: 'c6b62c6f-7ead-4fd6-9922-e952131177ff',
    request_id: '10e11780-df2f-45dc-a1ff-4540af32e9c0',
    ...(usage ? { usage } : {}),
  });
}

/** What `model_spend_turns` holds after that run. */
export const CURSOR_SPEND_ROW = {
  engine: 'cursor-agent',
  cost_usd: null,
  input_tokens: 7,
  cached_input_tokens: 147695,
  cache_write_tokens: 39331,
  output_tokens: 548,
};

export const SPEND_ROW_COLUMNS = Object.keys(CURSOR_SPEND_ROW).join(', ');
