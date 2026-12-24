// @vitest-environment happy-dom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type Post, type Timeline as Page, type User } from '../api';
import { AuthProvider } from './AuthGate';
import { Timeline, type TimelineHandle } from './Timeline';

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
    root = undefined;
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

  describe('signed in', () => {
    const user: User = {
      id: 'viewer-id',
      handle: 'viewer',
      displayName: 'Viewer',
      bio: null,
      email: 'viewer@example.com',
      createdAt: '2026-01-01T00:00:00.000Z',
      emailVerifiedAt: '2026-01-01T00:00:00.000Z',
    };
    const page = (posts: Post[], nextCursor: string | null = null): Page => ({ posts, nextCursor });
    const button = (container: HTMLElement, label: string) =>
      [...container.querySelectorAll('button')].find((el) => el.textContent === label);
    const click = (container: HTMLElement, label: string) =>
      act(async () => button(container, label)!.click());
    const texts = (container: HTMLElement) =>
      [...container.querySelectorAll('.post .body')].map((el) => el.textContent);
    const pressed = (container: HTMLElement) =>
      [...container.querySelectorAll('[aria-pressed="true"]')].map((el) => el.textContent);

    function deferred() {
      let resolve!: (value: Page) => void;
      const promise = new Promise<Page>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    async function render(viewer: User | null = user) {
      const container = document.createElement('div');
      const ref = createRef<TimelineHandle>();
      const show = (current: User | null) => act(async () => {
        root ??= createRoot(container);
        root.render(
          <AuthProvider user={current} showAuth={vi.fn()}>
            <Timeline ref={ref} />
          </AuthProvider>,
        );
      });
      await show(viewer);
      return { container, ref, show };
    }

    it('switches views and loads more of the selected one', async () => {
      const following = vi.spyOn(api, 'timeline')
        .mockResolvedValueOnce(page([post('f1', 'followed 1')], 'f-2'))
        .mockResolvedValueOnce(page([post('f1', 'followed 1')], 'f-2'))
        .mockResolvedValueOnce(page([post('f2', 'followed 2')]));
      const everyone = vi.spyOn(api, 'everyoneTimeline')
        .mockResolvedValueOnce(page([post('e1', 'anyone 1')], 'e-2'))
        .mockResolvedValueOnce(page([post('e2', 'anyone 2')]));
      const { container } = await render();
      expect(pressed(container)).toEqual(['Following']);
      expect(texts(container)).toEqual(['followed 1']);

      await click(container, 'Everyone');
      expect(pressed(container)).toEqual(['Everyone']);
      expect(texts(container)).toEqual(['anyone 1']);
      await click(container, 'Load more');
      expect(texts(container)).toEqual(['anyone 1', 'anyone 2']);
      expect(everyone.mock.calls).toEqual([[], ['e-2']]);

      await click(container, 'Following');
      await click(container, 'Load more');
      expect(texts(container)).toEqual(['followed 1', 'followed 2']);
      expect(following.mock.calls).toEqual([[], [], ['f-2']]);
    });

    it('ignores late responses for the view just left', async () => {
      const latePage = deferred();
      const lateMore = deferred();
      vi.spyOn(api, 'timeline')
        .mockReturnValueOnce(latePage.promise)
        .mockResolvedValueOnce(page([post('f1', 'followed 1')], 'f-2'))
        .mockReturnValueOnce(lateMore.promise);
      vi.spyOn(api, 'everyoneTimeline')
        .mockImplementation(async () => page([post('e1', 'anyone 1')], 'e-2'));
      const { container } = await render();

      await click(container, 'Everyone');
      await act(async () => latePage.resolve(page([post('late', 'late first page')])));
      expect(texts(container)).toEqual(['anyone 1']);

      await click(container, 'Following');
      await click(container, 'Load more');
      await click(container, 'Everyone');
      await act(async () => lateMore.resolve(page([post('late', 'late next page')])));
      expect(texts(container)).toEqual(['anyone 1']);
      expect(button(container, 'Load more')?.disabled).toBe(false);
    });

    it('keeps posts made while the open view is loading, each once', async () => {
      const first = deferred();
      vi.spyOn(api, 'timeline').mockReturnValue(first.promise);
      const { container, ref } = await render();

      act(() => ref.current!.prepend(post('listed', 'in the response')));
      act(() => ref.current!.prepend(post('missed', 'not in the response')));
      await act(async () => first.resolve(page([
        post('listed', 'in the response'),
        post('f1', 'followed 1'),
      ])));

      expect(texts(container)).toEqual(['not in the response', 'in the response', 'followed 1']);
    });

    it('offers everyone\'s posts when Following is empty', async () => {
      vi.spyOn(api, 'timeline').mockResolvedValue(page([]));
      vi.spyOn(api, 'everyoneTimeline').mockResolvedValue(page([post('e1', 'anyone 1')]));
      const { container } = await render();

      await click(container, 'See everyone’s posts');

      expect(pressed(container)).toEqual(['Everyone']);
      expect(texts(container)).toEqual(['anyone 1']);
    });

    it('shows visitors no switch, and reloads the list on logout', async () => {
      const timeline = vi.spyOn(api, 'timeline')
        .mockResolvedValueOnce(page([post('f1', 'followed 1')]))
        .mockResolvedValueOnce(page([]));
      const { container, show } = await render();
      expect(container.querySelector('.timeline-views')).not.toBeNull();

      await show(null);

      expect(timeline).toHaveBeenCalledTimes(2);
      expect(container.querySelector('button')).toBeNull();
      expect(container.querySelector('.empty')?.textContent).toBe('Nothing here yet. Write the first post.');
    });
  });
});
