// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Post, type User } from '../api';
import { clearDrafts } from '../lib/drafts';
import { AuthProvider } from './AuthGate';
import { PostDetail } from './PostDetail';

const post: Post = {
  id: 'post-id',
  text: 'hello',
  replyToId: null,
  replyTo: null,
  repostOfId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  author: { id: 'author-id', handle: 'author', displayName: 'Author' },
  likeCount: 0,
  liked: false,
  reposted: false,
  repostOf: null,
};

const verifiedUser: User = {
  id: 'viewer-id',
  handle: 'viewer',
  displayName: 'Viewer',
  email: 'viewer@example.com',
  bio: null,
  emailVerifiedAt: '2026-08-22T00:00:00.000Z',
  createdAt: '2026-08-22T00:00:00.000Z',
};

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('PostDetail posting notices', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    clearDrafts();
    vi.restoreAllMocks();
  });

  it('shows an activation notice and resend control for unverified replies', async () => {
    vi.spyOn(api, 'postDetail').mockResolvedValue({ post, replies: [] });
    const resend = vi.spyOn(api, 'resendActivation').mockResolvedValue({
      ...verifiedUser,
      emailVerifiedAt: null,
      emailDelivery: 'sent',
    });
    const onUserChange = vi.fn();
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={{ ...verifiedUser, emailVerifiedAt: null }} showAuth={vi.fn()}>
          <PostDetail id="post-id" user={{ ...verifiedUser, emailVerifiedAt: null }} logout={vi.fn()} onUserChange={onUserChange} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Verify your email before replying.');
    await act(async () => {
      container.querySelector('.reply-compose button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(resend).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Activation email sent.');
    expect(container.textContent).toContain('Verify your email before replying.');
    expect(onUserChange).not.toHaveBeenCalled();
  });

  it('identifies a development-only logged activation link', async () => {
    vi.spyOn(api, 'postDetail').mockResolvedValue({ post, replies: [] });
    vi.spyOn(api, 'resendActivation').mockResolvedValue({
      ...verifiedUser,
      emailVerifiedAt: null,
      emailDelivery: 'logged',
    });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={{ ...verifiedUser, emailVerifiedAt: null }} showAuth={vi.fn()}>
          <PostDetail id="post-id" user={{ ...verifiedUser, emailVerifiedAt: null }} logout={vi.fn()} onUserChange={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.reply-compose button')?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Activation link logged for development; check the server logs.');
    expect(container.textContent).not.toContain('Activation email sent.');
  });

  it('shows resend delivery failure without a success message', async () => {
    vi.spyOn(api, 'postDetail').mockResolvedValue({ post, replies: [] });
    vi.spyOn(api, 'resendActivation').mockRejectedValue(
      new ApiError(503, 'activation email unavailable', { error: 'activation email unavailable' }),
    );
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={{ ...verifiedUser, emailVerifiedAt: null }} showAuth={vi.fn()}>
          <PostDetail id="post-id" user={{ ...verifiedUser, emailVerifiedAt: null }} logout={vi.fn()} onUserChange={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.reply-compose button')?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('activation email unavailable');
    expect(container.textContent).not.toContain('Activation email sent.');
  });

  it('shows the server-provided cooldown for replies', async () => {
    vi.spyOn(api, 'postDetail').mockResolvedValue({ post, replies: [] });
    vi.spyOn(api, 'reply').mockRejectedValue(
      new ApiError(403, 'posting cooldown', {
        error: 'posting cooldown',
        retryAfterSeconds: 42,
      }),
    );
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={verifiedUser} showAuth={vi.fn()}>
          <PostDetail id="post-id" user={verifiedUser} logout={vi.fn()} onUserChange={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const form = container.querySelector('.reply-compose form') ?? container.querySelector('form.reply-compose');
    await act(async () => {
      setTextareaValue(textarea, 'a reply');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain('try again in 42 seconds');
  });

  it('prompts anonymous visitors before replying', async () => {
    vi.spyOn(api, 'postDetail').mockResolvedValue({ post, replies: [] });
    const reply = vi.spyOn(api, 'reply');
    const showAuth = vi.fn();
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={null} showAuth={showAuth}>
          <PostDetail id="post-id" user={null} logout={vi.fn()} onUserChange={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.reply-compose button')?.click();
    });

    expect(showAuth).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
  });
});

describe('PostDetail reply line', () => {
  it('shows whom the opened reply answers but not on the replies below it', async () => {
    const parent = { id: 'parent-id', author: { id: 'p', handle: 'parent', displayName: 'Parent' } };
    const child: Post = {
      ...post,
      id: 'child-id',
      text: 'a nested reply',
      replyToId: post.id,
      replyTo: { id: post.id, author: post.author },
    };
    vi.spyOn(api, 'postDetail').mockResolvedValue({
      post: { ...post, replyToId: parent.id, replyTo: parent },
      replies: [child],
    });
    const container = document.createElement('div');
    let root: Root | undefined;

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthProvider user={verifiedUser} showAuth={vi.fn()}>
          <PostDetail id="post-id" user={verifiedUser} logout={vi.fn()} onUserChange={vi.fn()} />
        </AuthProvider>,
      );
      await Promise.resolve();
    });

    const link = container.querySelector('[aria-label="Post detail"] .replying-to a');
    expect(link?.textContent).toBe('Replying to @parent');
    expect(link?.getAttribute('href')).toBe('/posts/parent-id');
    const replies = container.querySelector('[aria-label="Replies"]');
    expect(replies?.textContent).toContain('a nested reply');
    expect(replies?.querySelector('.replying-to')).toBeNull();

    act(() => root?.unmount());
    vi.restoreAllMocks();
  });
});
