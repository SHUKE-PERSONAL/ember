// @vitest-environment happy-dom

import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { PostText } from './PostText';

describe('PostText', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
  });

  it('links mentions and topics while preserving punctuation and email text', async () => {
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(<PostText text="Hi @ada, #Ember! ada@example.com" />);
      await Promise.resolve();
    });

    expect(container.querySelector('a[href="/@ada"]')?.textContent).toBe('@ada');
    expect(container.querySelector('a[href="/topic/ember"]')?.textContent).toBe('#Ember');
    expect(container.textContent).toBe('Hi @ada, #Ember! ada@example.com');
    expect(container.querySelectorAll('a')).toHaveLength(2);
  });

  function render(text: string) {
    const container = document.createElement('div');
    act(() => {
      root = createRoot(container);
      root.render(<PostText text={text} />);
    });
    expect(container.textContent).toBe(text);
    return [...container.querySelectorAll('a')];
  }

  it.each(['http://example.com', 'https://example.com/a?b=c&d=%20#e'])('links the address %s', (address) => {
    const [link, ...others] = render(`see ${address} now`);
    expect(others).toEqual([]);
    expect(link.textContent).toBe(address);
    expect(link.getAttribute('href')).toBe(address);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer nofollow');
  });

  it.each(['javascript:alert(1)', 'example.com', 'https://', 'https://...'])('leaves %s as plain text', (text) => {
    expect(render(text)).toEqual([]);
  });

  it.each([
    ...['.', ',', ';', ':', '!', '?', '"', "'", '”', ')', ').', '?!'].map((end) => [
      `https://example.com/a${end}`,
      'https://example.com/a',
    ]),
    ['见https://example.com/a，很好', 'https://example.com/a'],
    ['见https://example.com/a很好', 'https://example.com/a'],
    ['https://example.com/a_(b)', 'https://example.com/a_(b)'],
    ['https://example.com/a_(b).', 'https://example.com/a_(b)'],
    ['https://example.com/a.b,c', 'https://example.com/a.b,c'],
  ])('ends the address in %s', (text, address) => {
    expect(render(text).map((link) => link.getAttribute('href'))).toEqual([address]);
  });

  it('ignores @ and # inside an address but links them elsewhere', () => {
    expect(render('https://example.com/@ada#ember').map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/@ada#ember',
    ]);
    const links = render('@ada #话题https://example.com/@ada#ember #ember');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['@ada', '/@ada'],
      ['#话题', `/topic/${encodeURIComponent('话题')}`],
      ['https://example.com/@ada#ember', 'https://example.com/@ada#ember'],
      ['#ember', '/topic/ember'],
    ]);
    expect(links[0].hasAttribute('target')).toBe(false);
  });
});
