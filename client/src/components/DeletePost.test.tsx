// @vitest-environment happy-dom

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Post, type User } from '../api';
import { AuthProvider } from './AuthGate';
import { PostDetail } from './PostDetail';
import { PostItem } from './PostItem';
import { Profile } from './Profile';
import { Search } from './Search';
import { Timeline } from './Timeline';
import { Topic } from './Topic';

const user: User = {
  id: 'viewer-id',
  handle: 'viewer',
  displayName: 'Viewer',
  email: 'viewer@example.com',
  bio: null,
  emailVerifiedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const viewer = { id: user.id, handle: user.handle, displayName: user.displayName };
const other = { id: 'other-id', handle: 'other', displayName: 'Other' };

const post = (id: string, overrides: Partial<Post> = {}): Post => ({
  id,
  text: `text of ${id}`,
  replyToId: null,
  replyTo: null,
  repostOfId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  author: viewer,
  likeCount: 0,
  liked: false,
  reposted: false,
  repostOf: null,
  ...overrides,
});

const replyTo = (parent: Post) => ({
  replyToId: parent.id,
  replyTo: { id: parent.id, author: parent.author },
});

const repostOf = (original: Post): Partial<Post> => ({
  text: '',
  repostOfId: original.id,
  repostOf: original,
});

let root: Root | undefined;
const confirm = vi.fn<(message: string) => boolean>();

beforeEach(() => {
  confirm.mockReset().mockReturnValue(true);
  vi.stubGlobal('confirm', confirm);
});

afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(element: ReactElement, currentUser: User | null = user) {
  const container = document.createElement('div');
  await act(async () => {
    root = createRoot(container);
    root.render(<AuthProvider user={currentUser} showAuth={vi.fn()}>{element}</AuthProvider>);
  });
  return container;
}

function deleteButton(container: HTMLElement, text = '') {
  const item = [...container.querySelectorAll('.post')].find((el) => el.textContent?.includes(text));
  return [...(item?.querySelectorAll('button') ?? [])].find((el) => el.textContent === 'Delete');
}

describe('delete control', () => {
  const original = post('original');

  it.each([
    ['own post', post('own'), user, true],
    ['own reply', post('own-reply', replyTo(post('parent', { author: other }))), user, true],
    ['post by someone else', post('foreign', { author: other }), user, false],
    ['own repost of an own post', post('repost', repostOf(original)), user, false],
    ['post seen signed out', post('own'), null, false],
  ])('%s', async (_name, item, currentUser, shown) => {
    const container = await render(<PostItem post={item} onDeleted={vi.fn()} />, currentUser);
    expect(Boolean(deleteButton(container))).toBe(shown);
  });

  it('sends nothing when the confirmation is cancelled', async () => {
    confirm.mockReturnValue(false);
    const deletePost = vi.spyOn(api, 'deletePost').mockResolvedValue(undefined);
    const onDeleted = vi.fn();
    const container = await render(<PostItem post={post('own')} onDeleted={onDeleted} />);

    await act(async () => deleteButton(container)!.click());

    expect(confirm).toHaveBeenCalledWith('Delete this post permanently?');
    expect(deletePost).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });
});

describe('deleting from a list', () => {
  const profile = {
    ...viewer,
    bio: null,
    createdAt: user.createdAt,
    followerCount: 0,
    followingCount: 0,
    isFollowing: false,
  };
  const noop = () => {};
  const lists = [
    {
      name: 'timeline',
      element: <Timeline />,
      load: () => vi.spyOn(api, 'timeline'),
      cursorCall: ['page-2'],
    },
    {
      name: 'profile',
      element: <Profile handle="viewer" user={user} logout={noop} />,
      load: () => {
        vi.spyOn(api, 'profile').mockResolvedValue(profile);
        return vi.spyOn(api, 'profilePosts');
      },
      cursorCall: ['viewer', 'page-2'],
    },
    {
      name: 'topic',
      element: <Topic tag="ember" user={user} logout={noop} />,
      load: () => vi.spyOn(api, 'topicPosts'),
      cursorCall: ['ember', 'page-2'],
    },
    {
      name: 'search',
      element: <Search query="ember" user={user} logout={noop} />,
      load: () => vi.spyOn(api, 'search'),
      cursorCall: ['ember', 'page-2'],
    },
  ];
  const page = (posts: Post[], nextCursor: string | null) => ({ posts, users: [], nextCursor });

  it.each(lists)('$name: removes the post and still loads the following ones', async (list) => {
    const load = list.load()
      .mockResolvedValueOnce(page([post('first'), post('last')], 'page-2'))
      .mockResolvedValueOnce(page([post('following')], null));
    const deletePost = vi.spyOn(api, 'deletePost').mockResolvedValue(undefined);
    const container = await render(list.element);
    const loadMore = () => container.querySelector<HTMLButtonElement>('.load-more');

    // Delete the last loaded post, then the only one left on screen.
    await act(async () => deleteButton(container, 'text of last')!.click());
    expect(container.textContent).not.toContain('text of last');
    expect(container.textContent).toContain('text of first');
    await act(async () => deleteButton(container, 'text of first')!.click());
    expect(deletePost.mock.calls).toEqual([['last'], ['first']]);
    expect(container.querySelector('.post')).toBeNull();
    expect(container.querySelector('.empty')).toBeNull();

    await act(async () => loadMore()!.click());

    expect(load).toHaveBeenLastCalledWith(...list.cursorCall);
    expect(container.textContent).toContain('text of following');
    expect(loadMore()).toBeNull();
  });

  it.each(lists)('$name: keeps the post and shows an error when the delete fails', async (list) => {
    list.load().mockResolvedValueOnce(page([post('kept')], null));
    vi.spyOn(api, 'deletePost').mockRejectedValue(new ApiError(503, 'service unavailable'));
    const container = await render(list.element);

    await act(async () => deleteButton(container, 'text of kept')!.click());

    expect(container.textContent).toContain('text of kept');
    expect(container.querySelector('.post .error')?.textContent).toBe('service unavailable');
    expect(deleteButton(container)?.disabled).toBe(false);
  });

  it('drops loaded reposts of the post and detaches loaded replies to it', async () => {
    const deleted = post('deleted');
    const reply = post('reply', { author: other, ...replyTo(deleted) });
    vi.spyOn(api, 'timeline').mockResolvedValue({
      posts: [
        post('repost', { author: other, ...repostOf(deleted) }),
        post('reply-repost', { author: other, ...repostOf(reply) }),
        reply,
        deleted,
      ],
      nextCursor: null,
    });
    vi.spyOn(api, 'deletePost').mockResolvedValue(undefined);
    const container = await render(<Timeline />);
    expect(container.querySelectorAll('.replying-to')).toHaveLength(2);
    const own = [...container.querySelectorAll('.post')].at(-1) as HTMLElement;

    await act(async () => {
      [...own.querySelectorAll('button')].find((el) => el.textContent === 'Delete')!.click();
    });

    expect(container.textContent).not.toContain('text of deleted');
    expect(container.querySelectorAll('.post')).toHaveLength(2);
    expect(container.querySelectorAll('.replying-to')).toHaveLength(0);
  });
});

describe('deleting from the post page', () => {
  const detail = () => {
    const parent = post('parent');
    return { post: parent, replies: [post('own-reply', replyTo(parent))] };
  };

  it('goes home after deleting the opened post', async () => {
    const location = { href: '/posts/parent' };
    vi.stubGlobal('location', location);
    vi.spyOn(api, 'postDetail').mockResolvedValue(detail());
    const deletePost = vi.spyOn(api, 'deletePost').mockResolvedValue(undefined);
    const container = await render(<PostDetail id="parent" user={user} logout={vi.fn()} onUserChange={vi.fn()} />);

    await act(async () => deleteButton(container, 'text of parent')!.click());

    expect(deletePost).toHaveBeenCalledWith('parent');
    expect(location.href).toBe('/');
  });

  it('stays on the page after deleting a reply', async () => {
    const location = { href: '/posts/parent' };
    vi.stubGlobal('location', location);
    vi.spyOn(api, 'postDetail').mockResolvedValue(detail());
    const deletePost = vi.spyOn(api, 'deletePost').mockResolvedValue(undefined);
    const container = await render(<PostDetail id="parent" user={user} logout={vi.fn()} onUserChange={vi.fn()} />);

    await act(async () => deleteButton(container, 'text of own-reply')!.click());

    expect(deletePost).toHaveBeenCalledWith('own-reply');
    expect(container.textContent).not.toContain('text of own-reply');
    expect(container.textContent).toContain('text of parent');
    expect(location.href).toBe('/posts/parent');
  });
});
