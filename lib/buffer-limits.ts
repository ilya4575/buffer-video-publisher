export type ChannelLimitInfo = {
  service: string;
  type?: string | null;
  maxCharacters?: number | null;
  twitterSubscription?: string | null;
};

export const MAX_TITLE_FOR_YOUTUBE_AND_PINTEREST = 100;
export const APP_MAX_TEXT_LENGTH = 10_000;

export function normalizeServiceName(service: string): string {
  return service.toLowerCase().replace(/[^a-z]/g, '');
}

function twitterLimit(subscription: string | null | undefined): number {
  const value = (subscription ?? '').toLowerCase();
  if (!value || value.includes('free') || value.includes('basic') || value.includes('none')) return 280;
  return 25_000;
}

/**
 * Maximum `text` length Buffer accepts for a video post on this channel.
 * Source: https://developers.buffer.com/guides/character-limits.md
 */
export function textLimitForChannel(channel: ChannelLimitInfo): number {
  const service = normalizeServiceName(channel.service);
  switch (service) {
    case 'facebook':
      return 5000;
    case 'instagram':
      return 2200;
    case 'twitter':
      return twitterLimit(channel.twitterSubscription);
    case 'tiktok':
      // A TikTok post with a video attached is limited to 2200, not 4000.
      return 2200;
    case 'threads':
      return 500;
    case 'bluesky':
      return 300;
    case 'youtube':
      return 5000;
    case 'pinterest':
      return 500;
    case 'linkedin':
      return 3000;
    case 'mastodon': {
      const server = channel.maxCharacters ?? 500;
      return Math.min(Math.max(server, 1), 20_000);
    }
    case 'substack':
      return 10_000;
    default:
      return APP_MAX_TEXT_LENGTH;
  }
}

/**
 * Length Buffer counts for one channel. Most networks use UTF-16 code units
 * (JavaScript string.length), but Instagram counts every line break as 2.
 */
export function countedTextLength(channel: ChannelLimitInfo, text: string): number {
  const service = normalizeServiceName(channel.service);
  if (service === 'instagram') {
    const lineBreaks = text.split('\n').length - 1;
    return text.length + lineBreaks;
  }
  return text.length;
}

export function titleLimitForChannel(channel: ChannelLimitInfo): number {
  const service = normalizeServiceName(channel.service);
  if (service === 'youtube' || service === 'pinterest') return MAX_TITLE_FOR_YOUTUBE_AND_PINTEREST;
  return 500;
}

export function forbidsAngleBrackets(channel: ChannelLimitInfo): boolean {
  return normalizeServiceName(channel.service) === 'youtube';
}

/** Returns a human-readable problem for one channel or null when the text fits. */
export function validateChannelText(
  channel: ChannelLimitInfo,
  channelName: string,
  title: string,
  text: string,
): string | null {
  const service = normalizeServiceName(channel.service);
  if (service === 'youtube' || service === 'pinterest') {
    if (title.length > MAX_TITLE_FOR_YOUTUBE_AND_PINTEREST) {
      return `${channelName}: название длиннее ${MAX_TITLE_FOR_YOUTUBE_AND_PINTEREST} символов`;
    }
  }
  if (forbidsAngleBrackets(channel) && (/[<>]/.test(title) || /[<>]/.test(text))) {
    return `${channelName}: YouTube не принимает символы < и > в названии и описании`;
  }
  const limit = textLimitForChannel(channel);
  const length = countedTextLength(channel, text);
  if (length > limit) {
    return `${channelName}: текст ${length} символов при лимите ${limit}`;
  }
  return null;
}

export type SelectedChannelLimits = {
  titleLimit: number;
  textLimit: number;
  forbidsAngleBrackets: boolean;
  restrictions: string[];
};

export function limitsForChannels(
  channels: Array<ChannelLimitInfo & { displayName?: string | null; name?: string }>,
): SelectedChannelLimits {
  let titleLimit = 500;
  let textLimit = APP_MAX_TEXT_LENGTH;
  let angleBrackets = false;
  const restrictions: string[] = [];

  for (const channel of channels) {
    const channelTitleLimit = titleLimitForChannel(channel);
    const channelTextLimit = textLimitForChannel(channel);
    titleLimit = Math.min(titleLimit, channelTitleLimit);
    textLimit = Math.min(textLimit, channelTextLimit);
    if (forbidsAngleBrackets(channel)) angleBrackets = true;

    const name = channel.displayName || channel.name || channel.service;
    if (channelTitleLimit < 500) {
      restrictions.push(`${name}: заголовок до ${channelTitleLimit}, текст до ${channelTextLimit} символов`);
    } else if (channelTextLimit < APP_MAX_TEXT_LENGTH) {
      restrictions.push(`${name}: текст до ${channelTextLimit} символов`);
    }
  }

  return { titleLimit, textLimit, forbidsAngleBrackets: angleBrackets, restrictions };
}
