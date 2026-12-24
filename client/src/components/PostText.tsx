import { Fragment } from 'react';

// Matches the server's rules in server/src/posts/tokens.ts; keep the two alike.
const TOKEN_PATTERN = /[@#][\p{L}\p{N}_-]+/gu;
const TOKEN_CHARACTER = /[\p{L}\p{N}_-]/u;
// ASCII URL characters only, so Chinese text or punctuation ends an address.
const ADDRESS_PATTERN = /https?:\/\/[a-z0-9][a-z0-9._~:/?#[\]@!$&'()*+,;=%-]*/gi;

interface PostLink {
  start: number;
  end: number;
  href: string;
  external: boolean;
}

// Punctuation that ends the sentence rather than the address.
function trimAddress(address: string) {
  return address.replace(address.includes('(') ? /[.,;:!?']+$/ : /[.,;:!?')]+$/, '');
}

function findLinks(text: string): PostLink[] {
  const links: PostLink[] = [];

  // Blank out addresses, keeping offsets, so an @ or # inside one is not a token.
  const withoutAddresses = text.replace(ADDRESS_PATTERN, (match, start: number) => {
    const href = trimAddress(match);
    links.push({ start, end: start + href.length, href, external: true });
    return ' '.repeat(href.length) + match.slice(href.length);
  });

  for (const match of withoutAddresses.matchAll(TOKEN_PATTERN)) {
    const token = match[0];
    const start = match.index ?? 0;
    const previous = start > 0 ? withoutAddresses[start - 1] : undefined;
    if (previous && TOKEN_CHARACTER.test(previous)) continue;

    const value = token.slice(1);
    const href = token[0] === '@'
      ? `/@${encodeURIComponent(value)}`
      : `/topic/${encodeURIComponent(value.toLowerCase())}`;
    links.push({ start, end: start + token.length, href, external: false });
  }

  return links.sort((a, b) => a.start - b.start);
}

// Post text with its links. A folded post passes the full text plus how much of
// it to show, so a link that crosses the cut still points to its full target.
export function PostText({ text, shownLength = text.length }: { text: string; shownLength?: number }) {
  const parts: React.ReactNode[] = [];
  let cursor = 0;

  for (const { start, end, href, external } of findLinks(text)) {
    if (start >= shownLength) break;
    parts.push(text.slice(cursor, start));
    parts.push(
      <a
        href={href}
        {...(external && { target: '_blank', rel: 'noopener noreferrer nofollow' })}
      >
        {text.slice(start, Math.min(end, shownLength))}
      </a>,
    );
    cursor = end;
  }

  parts.push(text.slice(cursor, shownLength));
  if (shownLength < text.length) parts.push('…');

  return <>{parts.map((part, index) => <Fragment key={index}>{part}</Fragment>)}</>;
}
