// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Post, type User } from '../api';
import { AuthProvider } from './AuthGate';
import { Search } from './Search';
import { Topic } from './Topic';

const user: User = {
  id: 'viewer-id',
  handle: 'viewer',
  displayName: 'Viewer',
  email: 'viewer@example.com',
  bio: null,
  emailVerifiedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const post = (id: string, text: string): Post => ({
  id,
  text,
  replyToId: null,
  replyTo: null,
  repostOfId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  author: { id: 'author-id', handle: 'author', displayName: 'Author' },
  likeCount: 0,
  liked: false,
  reposted: false,
  repostOf: null,
});

describe('topic and search views', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
  });

  it('shows an empty topic state', async () => {
    vi.spyOn(api, 'topicPosts').mockResolvedValue({ posts: [], nextCursor: null });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={user} showAuth={vi.fn()}>
          <Topic tag="ember" user={user} logout={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    expect(api.topicPosts).toHaveBeenCalledWith('ember');
    expect(container.textContent).toContain('No posts found for #ember.');
  });

  it('shows an empty search state', async () => {
    vi.spyOn(api, 'search').mockResolvedValue({
      posts: [],
      users: [],
      nextCursor: null,
    });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={user} showAuth={vi.fn()}>
          <Search query="missing" user={user} logout={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    expect(api.search).toHaveBeenCalledWith('missing');
    expect(container.textContent).toContain('No results found.');
  });

  async function renderSearch() {
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={user} showAuth={vi.fn()}>
          <Search query="ember" user={user} logout={vi.fn()} />
        </AuthProvider>,
      );
    });
    return container;
  }

  it('keeps search results when loading more fails, and can retry', async () => {
    const search = vi
      .spyOn(api, 'search')
      .mockResolvedValueOnce({
        posts: [post('1', 'First page')],
        users: [{ id: 'person-id', handle: 'person', displayName: 'Person' }],
        nextCursor: 'page-2',
      })
      .mockRejectedValueOnce(new ApiError(503, 'service unavailable'))
      .mockResolvedValueOnce({ posts: [post('2', 'Second page')], users: [], nextCursor: null });
    const container = await renderSearch();
    const loadMore = () => container.querySelector<HTMLButtonElement>('.load-more');

    await act(async () => loadMore()!.click());

    expect(container.querySelector('.error')?.textContent).toBe('service unavailable');
    expect(container.textContent).toContain('First page');
    expect(container.textContent).toContain('@person');
    expect(loadMore()?.textContent).toBe('Load more');
    expect(loadMore()?.disabled).toBe(false);

    await act(async () => loadMore()!.click());

    expect(search.mock.calls).toEqual([['ember'], ['ember', 'page-2'], ['ember', 'page-2']]);
    expect(container.textContent).toContain('First page');
    expect(container.textContent).toContain('Second page');
    expect(container.querySelector('.error')).toBeNull();
  });

  it('shows an error when the search fails', async () => {
    vi.spyOn(api, 'search').mockRejectedValue(new Error('offline'));
    const container = await renderSearch();

    expect(container.querySelector('.error')?.textContent).toBe('could not search');
    expect(container.textContent).not.toContain('No results found.');
  });
});
