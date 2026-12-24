export type PostTokenType = 'mention' | 'topic';

export interface PostToken {
  type: PostTokenType;
  value: string;
}

// Matches the client's rules in client/src/components/PostText.tsx; keep the two alike.
const TOKEN_PATTERN = /[@#][\p{L}\p{N}_-]+/gu;
const TOKEN_CHARACTER = /[\p{L}\p{N}_-]/u;
// ASCII URL characters only, so Chinese text or punctuation ends an address.
const ADDRESS_PATTERN = /https?:\/\/[a-z0-9][a-z0-9._~:/?#[\]@!$&'()*+,;=%-]*/gi;
export const VALID_TOKEN_VALUE = /^[\p{L}\p{N}_-]+$/u;

// Punctuation that ends the sentence rather than the address.
function trimAddress(address: string) {
  return address.replace(address.includes('(') ? /[.,;:!?']+$/ : /[.,;:!?')]+$/, '');
}

export function extractPostTokens(text: string): PostToken[] {
  const tokens: PostToken[] = [];

  // Blank out addresses so an @ or # inside one is not a token.
  const withoutAddresses = text.replace(ADDRESS_PATTERN, (match) => {
    const { length } = trimAddress(match);
    return ' '.repeat(length) + match.slice(length);
  });

  for (const match of withoutAddresses.matchAll(TOKEN_PATTERN)) {
    const start = match.index ?? 0;
    const previous = start > 0 ? withoutAddresses[start - 1] : undefined;
    if (previous && TOKEN_CHARACTER.test(previous)) continue;

    const token = match[0];
    tokens.push({
      type: token[0] === '@' ? 'mention' : 'topic',
      value: token.slice(1),
    });
  }

  return tokens;
}

export function normalizeTopicTag(value: string) {
  const tag = value.trim().replace(/^#/, '');
  return VALID_TOKEN_VALUE.test(tag) ? tag.toLowerCase() : null;
}

export function postHasTopic(text: string, tag: string) {
  const normalizedTag = normalizeTopicTag(tag);
  if (!normalizedTag) return false;

  return extractPostTokens(text).some(
    (token) => token.type === 'topic' && token.value.toLowerCase() === normalizedTag,
  );
}
