// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type Post } from '../api';
import { AuthProvider } from './AuthGate';
import { Timeline } from './Timeline';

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

describe('Timeline', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
  });

  async function renderTimeline() {
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={null} showAuth={vi.fn()}>
          <Timeline />
        </AuthProvider>,
      );
    });
    return container;
  }

  it('keeps loaded posts when loading more fails, and can retry', async () => {
    const timeline = vi
      .spyOn(api, 'timeline')
      .mockResolvedValueOnce({ posts: [post('1', 'First page')], nextCursor: 'page-2' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ posts: [post('2', 'Second page')], nextCursor: null });
    const container = await renderTimeline();
    const loadMore = () => container.querySelector<HTMLButtonElement>('.load-more');

    await act(async () => loadMore()!.click());

    expect(container.querySelector('.error')?.textContent).toBe('could not load more');
    expect(container.textContent).toContain('First page');
    expect(loadMore()?.textContent).toBe('Load more');
    expect(loadMore()?.disabled).toBe(false);

    await act(async () => loadMore()!.click());

    expect(timeline.mock.calls).toEqual([[], ['page-2'], ['page-2']]);
    expect(container.textContent).toContain('First page');
    expect(container.textContent).toContain('Second page');
    expect(container.querySelector('.error')).toBeNull();
  });

  it('shows an error when the timeline cannot be loaded', async () => {
    vi.spyOn(api, 'timeline').mockRejectedValue(new Error('offline'));
    const container = await renderTimeline();

    expect(container.querySelector('.error')?.textContent).toBe('could not load timeline');
  });
});
