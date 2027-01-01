export type GithubTokenPrefix = 'ghp_' | 'gho_' | 'ghu_' | 'ghs_' | 'ghr_';
export function hasGithubChecksum(token: string): boolean;
export function fakeGithubToken(prefix: GithubTokenPrefix): string;
export function randomGithubToken(prefix: GithubTokenPrefix): string;
export function encodedGithubLogin(token: string): string;
