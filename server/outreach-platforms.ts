/**
 * Sites where people talk to each other under an account. The outreach agent opens none of
 * them, not even to read: no sign-in, no post, no reply, no message. What it knows of such a
 * community comes from search results. This list is the only place they are named; a name
 * covers everything under it.
 */
const SOCIAL_PLATFORMS: readonly string[] = [
  ...['x.com', 'twitter.com', 't.co', 'facebook.com', 'fb.com', 'fb.me', 'messenger.com'],
  ...['instagram.com', 'threads.net', 'threads.com', 'whatsapp.com', 'wa.me'],
  ...['linkedin.com', 'lnkd.in', 'xing.com', 'reddit.com', 'redd.it', 'redditmedia.com'],
  ...['tiktok.com', 'youtube.com', 'youtu.be', 'twitch.tv', 'vimeo.com', 'pinterest.com', 'pin.it'],
  ...['snapchat.com', 'tumblr.com', 'quora.com', 'medium.com', 'substack.com', 'patreon.com'],
  ...['discord.com', 'discord.gg', 'discordapp.com', 'slack.com', 'telegram.org', 'telegram.me'],
  ...['t.me', 'signal.org', 'line.me', 'wechat.com', 'weixin.qq.com', 'weibo.com', 'qq.com'],
  ...['bsky.app', 'bsky.social', 'mastodon.social', 'mastodon.online', 'mstdn.social'],
  ...[
    'fosstodon.org',
    'hachyderm.io',
    'infosec.exchange',
    'lemmy.world',
    'lemmy.ml',
    'kbin.social',
  ],
  ...['news.ycombinator.com', 'lobste.rs', 'producthunt.com', 'indiehackers.com', 'dev.to'],
  ...['hashnode.com', 'hashnode.dev', 'stackoverflow.com', 'stackexchange.com', 'superuser.com'],
  ...['serverfault.com', 'askubuntu.com', 'mathoverflow.net', 'nextdoor.com', 'meetup.com'],
  ...['vk.com', 'ok.ru', 'truthsocial.com', 'gab.com', 'parler.com', 'minds.com', 'mewe.com'],
  ...['clubhouse.com', 'warpcast.com', 'farcaster.xyz', 'slashdot.org', 'fark.com', 'digg.com'],
  ...['skool.com', 'circle.so', 'groups.google.com', 'groups.io', 'chat.google.com'],
];
const PLATFORMS = new Set(SOCIAL_PLATFORMS);

export function hostOfUrl(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url);
    if (!/^https?:$/.test(protocol)) return null;
    return hostname.toLowerCase().replace(/\.+$/, '') || null;
  } catch {
    return null;
  }
}

/** The platform this address belongs to, or null. */
export function socialPlatformOf(url: string): string | null {
  const labels = hostOfUrl(url)?.split('.') ?? [];
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join('.');
    if (PLATFORMS.has(name)) return name;
  }
  return null;
}
