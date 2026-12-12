/**
 * Skills that only work on some hosts declare it in SKILL.md frontmatter:
 *
 *   platforms: [darwin]   # process.platform values the skill runs on
 *   local-only: true      # only in the single-user local server (desktop app)
 *
 * A skill whose requirements this server does not meet is left out of skill
 * lists, skill loading, the scripts PATH and the Claude plugin sync, so agents
 * on a Linux Hub are never offered the Apple app skills.
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import matter from 'gray-matter';
import { isLocalBundledServer } from './local-mode.js';

export interface SkillHost {
  platform: NodeJS.Platform;
  local: boolean;
}

export function currentSkillHost(): SkillHost {
  return { platform: process.platform, local: isLocalBundledServer() };
}

export function skillFrontmatterFitsHost(
  data: Record<string, unknown> | null | undefined,
  host: SkillHost = currentSkillHost(),
): boolean {
  if (!data) return true;
  const platforms = data.platforms;
  if (platforms !== undefined) {
    const list = (Array.isArray(platforms) ? platforms : [platforms]).map((p) => String(p));
    if (!list.includes(host.platform)) return false;
  }
  if (data['local-only'] === true && !host.local) return false;
  return true;
}

/** Read a skill file's frontmatter; unreadable or missing files impose nothing. */
export function skillFileFitsHost(mdPath: string, host: SkillHost = currentSkillHost()): boolean {
  try {
    const { data } = matter(readFileSync(mdPath, 'utf-8'));
    return skillFrontmatterFitsHost(data, host);
  } catch {
    return true;
  }
}

/** A directory skill (`<dir>/SKILL.md`) fits this host. */
export function skillDirFitsHost(skillDir: string, host: SkillHost = currentSkillHost()): boolean {
  const md = path.join(skillDir, 'SKILL.md');
  return !existsSync(md) || skillFileFitsHost(md, host);
}
