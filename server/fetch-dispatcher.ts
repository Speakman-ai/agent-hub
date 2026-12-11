import { Agent, setGlobalDispatcher } from 'undici';

/**
 * Routes the global `fetch` through the `undici` package from npm instead of
 * the copy bundled with Node.
 *
 * Node 24's bundled undici (before 7.30.4) asserts in `Parser.finish` when a
 * peer closes the connection while the parser is paused for backpressure. The
 * throw comes from the socket's end event, outside any `await`, so it kills the
 * process; a dev server the agent stops mid-probe is enough. The npm release
 * resumes and drains the paused parser on EOF, so the response completes or
 * fails with a truncation error instead. `fetch` looks up the dispatcher on a
 * global symbol shared across undici copies, so this covers every caller.
 */
export function installFetchDispatcher(): Agent {
  const agent = new Agent();
  setGlobalDispatcher(agent);
  return agent;
}
