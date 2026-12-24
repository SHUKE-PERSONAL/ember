// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type Post, type User } from '../api';
import { AuthProvider } from './AuthGate';
import { PostItem } from './PostItem';

const post: Post = {
  id: 'post-id',
  text: 'hello',
  replyToId: null,
  replyTo: null,
  repostOfId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  author: { id: 'author-id', handle: 'author', displayName: 'Author' },
  likeCount: 1,
  liked: false,
  reposted: false,
  repostOf: null,
};

const user: User = {
  id: 'viewer-id',
  handle: 'viewer',
  displayName: 'Viewer',
  email: 'viewer@example.com',
  bio: null,
  emailVerifiedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('PostItem interactions', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
  });

  it('updates like and repost controls from API state', async () => {
    vi.spyOn(api, 'like').mockResolvedValue({ liked: true, likeCount: 2 });
    vi.spyOn(api, 'repost').mockResolvedValue({ reposted: true, post });
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={user} showAuth={vi.fn()}>
          <PostItem post={post} onDeleted={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    const buttons = container.querySelectorAll('.post-actions button');
    await act(async () => {
      (buttons[0] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(api.like).toHaveBeenCalledWith('post-id');
    expect(container.textContent).toContain('Unlike · 2');

    await act(async () => {
      (buttons[1] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(api.repost).toHaveBeenCalledWith('post-id');
    expect(container.textContent).toContain('Unrepost');
    container.remove();
  });

  it('prompts anonymous actions without calling mutating APIs', async () => {
    const showAuth = vi.fn();
    const like = vi.spyOn(api, 'like');
    const repost = vi.spyOn(api, 'repost');
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={null} showAuth={showAuth}>
          <PostItem post={post} onDeleted={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    const actions = container.querySelectorAll('.post-actions button');
    await act(async () => {
      (actions[0] as HTMLButtonElement).click();
      (actions[1] as HTMLButtonElement).click();
      (actions[2] as HTMLButtonElement).click();
    });

    expect(showAuth).toHaveBeenCalledTimes(3);
    expect(like).not.toHaveBeenCalled();
    expect(repost).not.toHaveBeenCalled();
    container.remove();
  });
});

describe('PostItem reply line', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
  });

  const replyTo = {
    id: 'parent/id',
    author: { id: 'parent-author-id', handle: 'parent', displayName: 'Parent' },
  };

  function render(item: Post) {
    const container = document.createElement('div');
    act(() => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={user} showAuth={vi.fn()}>
          <PostItem post={item} onDeleted={vi.fn()} />
        </AuthProvider>,
      );
    });
    return container;
  }

  it('links a reply to its parent above the text', () => {
    const container = render({ ...post, replyToId: replyTo.id, replyTo });

    const link = container.querySelector('.replying-to a');
    expect(link?.textContent).toBe('Replying to @parent');
    expect(link?.getAttribute('href')).toBe('/posts/parent%2Fid');
    expect(container.querySelector('.replying-to')?.nextElementSibling?.className).toBe('body');
  });

  it('shows no line on a top-level post', () => {
    expect(render(post).textContent).not.toContain('Replying to');
  });

  it('shows the line of a reposted reply inside the embedded original', () => {
    const container = render({
      ...post,
      text: '',
      repostOfId: 'reply-id',
      repostOf: {
        id: 'reply-id',
        text: 'the reply',
        replyToId: replyTo.id,
        replyTo,
        repostOfId: null,
        createdAt: post.createdAt,
        author: { id: 'replier-id', handle: 'replier', displayName: 'Replier' },
      },
    });

    expect(container.querySelectorAll('.replying-to')).toHaveLength(1);
    const link = container.querySelector('.repost-original .replying-to a');
    expect(link?.textContent).toBe('Replying to @parent');
    expect(link?.getAttribute('href')).toBe('/posts/parent%2Fid');
  });
});

describe('PostItem fold', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
  });

  function render(item: Post) {
    const container = document.createElement('div');
    act(() => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={user} showAuth={vi.fn()}>
          <PostItem post={item} onDeleted={vi.fn()} />
        </AuthProvider>,
      );
    });
    return container.querySelector('.body') as HTMLElement;
  }

  const asPost = (text: string): Post => ({ ...post, text });
  const asRepost = (text: string): Post => ({
    ...post,
    text: '',
    repostOfId: 'original-id',
    repostOf: {
      id: 'original-id',
      text,
      replyToId: null,
      replyTo: null,
      repostOfId: null,
      createdAt: post.createdAt,
      author: { id: 'other-id', handle: 'other', displayName: 'Other' },
    },
  });

  // The emoji is one of the 140 characters but two UTF-16 units.
  const lead = `😀${'x'.repeat(133)} `;

  describe.each([['post', asPost], ['repost', asRepost]])('of a %s', (_, build) => {
    it.each([
      ['@shuke', '@shuk', '/@shuke'],
      ['#embers', '#embe', '/topic/embers'],
      ['https://example.com/a', 'https', 'https://example.com/a'],
    ])('keeps the full target of %s across the cut', (token, shown, href) => {
      const text = `${lead}${token} and @later`;
      const body = render(build(text));

      expect(body.firstChild?.textContent).toBe(lead);
      expect(body.textContent).toBe(`${lead}${shown}…展开 / Show more`);
      const links = [...body.querySelectorAll('a')];
      expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([[shown, href]]);

      act(() => body.querySelector('button')?.click());
      expect(body.textContent).toBe(`${text}收起 / Show less`);
      expect([...body.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([href, '/@later']);
    });
  });

  it('does not fold a post of exactly 140 characters', () => {
    const body = render(asPost(`${lead}@shuk`));
    expect(body.textContent).toBe(`${lead}@shuk`);
  });
});
