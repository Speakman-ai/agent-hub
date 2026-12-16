/**
 * Writes committed rules: `.agent-hub/rules/<name>.md` inside a session
 * worktree, so a rule added through the API ships on the session branch like
 * any other change. Only the Hub's own rules directory is writable; rules from
 * `.cursor/rules`, `.claude/rules`, `CLAUDE.md` and `AGENTS.md` are read-only
 * here because the Hub does not own their format.
 */
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import {
  PROJECT_RULE_MAX_BYTES,
  PROJECT_RULE_MAX_FILES,
  loadProjectRules,
  type ProjectRule,
} from './project-rules.js';
import {
  RuleValidationError,
  normalizeRuleBody,
  normalizeRuleDescription,
  normalizeRuleGlobs,
  normalizeRuleName,
} from './rule-fields.js';
import { PROJECT_RULES_DIR, proposedRuleFile } from '../shared/utils/projectRules.js';

export class ProjectRuleConflictError extends Error {}
export class ProjectRuleNotFoundError extends Error {}
export { RuleValidationError };

export interface ProjectRuleWriteInput {
  name: unknown;
  description?: unknown;
  globs?: unknown;
  alwaysApply?: unknown;
  body: unknown;
}

function normalizeInput(input: ProjectRuleWriteInput) {
  const name = normalizeRuleName(input.name);
  if (input.alwaysApply !== undefined && typeof input.alwaysApply !== 'boolean') {
    throw new RuleValidationError('alwaysApply must be a boolean');
  }
  const fields = {
    name,
    description: normalizeRuleDescription(input.description),
    globs: normalizeRuleGlobs(input.globs),
    alwaysApply: input.alwaysApply === true,
    body: normalizeRuleBody(input.body, PROJECT_RULE_MAX_BYTES),
  };
  // The loader skips a file over its cap, so judge the whole file, frontmatter included.
  const content = proposedRuleFile(fields).content;
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > PROJECT_RULE_MAX_BYTES) {
    throw new RuleValidationError(
      `rule file would be ${bytes} bytes, over the ${PROJECT_RULE_MAX_BYTES}-byte limit`,
    );
  }
  return { name, content };
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * Each filesystem step acts and then handles the outcome, instead of checking
 * first: another request or process can change the tree between a check and
 * the action. These map the codes that outcome can carry to API errors.
 */
function fsFailure(err: unknown, file: string): never {
  const code = errnoCode(err);
  if (code === 'ENOENT') throw new ProjectRuleNotFoundError('Rule not found');
  if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
    throw new RuleValidationError(`${file} is a symlink or not a regular file`);
  }
  throw err;
}

/**
 * Absolute path of `<name>.md` under the rules dir. Every directory from the
 * worktree root down must be a real directory, never a symlink: a linked
 * folder would let `.agent-hub/rules/<x>` alias somewhere else, such as the
 * read-only `.claude/rules` or a path outside the worktree, so no link is
 * followed and containment needs no resolving. When creating, it makes each
 * missing directory (another request having made it first is fine); a
 * non-recursive mkdir on a link fails with EEXIST and is then refused here.
 */
async function ruleFilePath(realRoot: string, name: string, create: boolean): Promise<string> {
  const rel = `${PROJECT_RULES_DIR}/${name}.md`;
  let current = realRoot;
  for (const segment of path.dirname(rel).split('/')) {
    const next = path.join(current, segment);
    const shown = path.relative(realRoot, next);
    if (create) {
      try {
        await fs.mkdir(next);
      } catch (err) {
        if (errnoCode(err) !== 'EEXIST') throw err;
      }
    }
    const stat = await fs.lstat(next).catch((err) => {
      if (errnoCode(err) === 'ENOENT') throw new ProjectRuleNotFoundError('Rule not found');
      throw err;
    });
    if (stat.isSymbolicLink()) {
      throw new RuleValidationError(
        `${shown} is a symlink; rules are only written into real folders under ${PROJECT_RULES_DIR}`,
      );
    }
    if (!stat.isDirectory()) throw new RuleValidationError(`${shown} is not a directory`);
    current = next;
  }
  return path.join(current, path.basename(rel));
}

/** The writable rule called `name`, or why it is not one. */
async function existingAgentHubRule(root: string, name: string): Promise<ProjectRule> {
  const loaded = await loadProjectRules(root);
  const rule = loaded.rules.find((r) => r.name === name);
  if (!rule) throw new ProjectRuleNotFoundError('Rule not found');
  if (rule.source !== 'agent-hub') {
    throw new RuleValidationError(
      `${rule.path} is read-only through the API; only ${PROJECT_RULES_DIR} rules can be changed`,
    );
  }
  return rule;
}

async function reload(root: string, name: string): Promise<ProjectRule> {
  const loaded = await loadProjectRules(root);
  const rule = loaded.rules.find((r) => r.name === name);
  if (!rule) throw new ProjectRuleNotFoundError('Rule not found after writing it');
  return rule;
}

/**
 * API writes to one worktree's rules run one at a time, so the name check,
 * the write and the read-back are a unit no other create, replace or delete
 * can interleave with. The Hub is one process, so an in-process queue per
 * worktree is enough; files are still published atomically below for readers
 * and for anything outside the Hub.
 */
const rootQueues = new Map<string, Promise<unknown>>();

async function withRulesLock<T>(realRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = rootQueues.get(realRoot) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  rootQueues.set(realRoot, tail);
  try {
    return await run;
  } finally {
    if (rootQueues.get(realRoot) === tail) rootQueues.delete(realRoot);
  }
}

/** Writes `content` to a new temp file beside `file`; never opens an existing path. */
async function writeTemp(file: string, content: string): Promise<string> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  await fs
    .writeFile(temp, content, { flag: 'wx' })
    .catch((err) => fsFailure(err, PROJECT_RULES_DIR));
  return temp;
}

async function regularRuleFile(file: string): Promise<void> {
  const stat = await fs.lstat(file).catch((err) => fsFailure(err, PROJECT_RULES_DIR));
  if (stat.isSymbolicLink()) throw new RuleValidationError('The rule file is a symlink');
  if (!stat.isFile()) throw new RuleValidationError('The rule file is not a regular file');
}

/** Creates `.agent-hub/rules/<name>.md`; refuses a name any committed rule already uses. */
export async function createProjectRule(
  root: string,
  input: ProjectRuleWriteInput,
): Promise<ProjectRule> {
  const fields = normalizeInput(input);
  const realRoot = await fs.realpath(root);
  return withRulesLock(realRoot, async () => {
    const loaded = await loadProjectRules(realRoot);
    const taken = loaded.rules.find((r) => r.name === fields.name);
    if (taken) {
      throw new ProjectRuleConflictError(`Rule "${fields.name}" already exists (${taken.path})`);
    }
    // The loader reads at most this many rule files; one more would be skipped,
    // or would push an existing rule out, so refuse before writing anything.
    if (loaded.fileCount >= PROJECT_RULE_MAX_FILES) {
      throw new ProjectRuleConflictError(
        `The project already has ${loaded.fileCount} rule files, the most the loader reads (${PROJECT_RULE_MAX_FILES})`,
      );
    }
    const file = await ruleFilePath(realRoot, fields.name, true);
    const temp = await writeTemp(file, fields.content);
    try {
      // link publishes the complete file and fails if the name exists, symlink or not.
      await fs.link(temp, file);
    } catch (err) {
      if (errnoCode(err) === 'EEXIST') {
        throw new ProjectRuleConflictError(`Rule "${fields.name}" already exists`);
      }
      fsFailure(err, PROJECT_RULES_DIR);
    } finally {
      await fs.rm(temp, { force: true });
    }
    return reload(realRoot, fields.name);
  });
}

/** Replaces the whole file of an existing `.agent-hub/rules` rule. */
export async function replaceProjectRule(
  root: string,
  name: string,
  input: Omit<ProjectRuleWriteInput, 'name'>,
): Promise<ProjectRule> {
  const fields = normalizeInput({ ...input, name });
  const realRoot = await fs.realpath(root);
  return withRulesLock(realRoot, async () => {
    await existingAgentHubRule(realRoot, name);
    const file = await ruleFilePath(realRoot, name, false);
    await regularRuleFile(file);
    const temp = await writeTemp(file, fields.content);
    try {
      // rename swaps the directory entry: readers see the old or the new file
      // whole, and a link put in its place is replaced, never written through.
      await fs.rename(temp, file);
    } catch (err) {
      await fs.rm(temp, { force: true });
      fsFailure(err, PROJECT_RULES_DIR);
    }
    return reload(realRoot, name);
  });
}

/** Deletes an `.agent-hub/rules` rule file. */
export async function deleteProjectRule(root: string, name: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  await withRulesLock(realRoot, async () => {
    await existingAgentHubRule(realRoot, name);
    const file = await ruleFilePath(realRoot, name, false);
    // unlink removes a symlink itself, never its target; still refuse one, like replace.
    await regularRuleFile(file);
    await fs.unlink(file).catch((err) => fsFailure(err, PROJECT_RULES_DIR));
  });
}
