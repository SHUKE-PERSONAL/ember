// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type MessageConversation, type MessageList, type Post, type Profile, type User } from './api';
import App from './App';
import { WELCOME_TRANSITION_DELAY_MS } from './components/WelcomeScreen';

const user: User = {
  id: 'user-id',
  handle: 'writer',
  displayName: 'Writer',
  email: 'writer@example.com',
  bio: null,
  emailVerifiedAt: '2026-08-22T00:00:00.000Z',
  createdAt: '2026-08-22T00:00:00.000Z',
};

const publicPost: Post = {
  id: 'public-post',
  text: 'A public post',
  replyToId: null,
  replyTo: null,
  repostOfId: null,
  createdAt: '2026-08-22T00:00:00.000Z',
  author: { id: 'author-id', handle: 'author', displayName: 'Public Author' },
  likeCount: 0,
  liked: false,
  reposted: false,
  repostOf: null,
};

const publicProfile: Profile = {
  id: 'author-id',
  handle: 'author',
  displayName: 'Public Author',
  bio: 'A public profile',
  createdAt: '2026-08-22T00:00:00.000Z',
  followerCount: 0,
  followingCount: 0,
  isFollowing: false,
};

const conversation = (id: string, unreadCount: number): MessageConversation => ({
  participant: { id, handle: id, displayName: id },
  lastMessage: {
    id: `message-${id}`,
    senderId: id,
    recipientId: user.id,
    createdAt: '2026-08-22T00:00:00.000Z',
    readAt: null,
  },
  unreadCount,
});

describe('activation route', () => {
  let root: Root | undefined;

  beforeEach(() => {
    vi.spyOn(api, 'messages').mockResolvedValue({ conversations: [] });
  });

  afterEach(() => {
    act(() => root?.unmount());
    window.history.replaceState({}, '', '/');
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('activates the token and shows success', async () => {
    window.history.replaceState({}, '', '/activate?token=valid-token');
    const activate = vi.spyOn(api, 'activate').mockResolvedValue(user);
    const me = vi.spyOn(api, 'me').mockResolvedValue(user);
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
    });

    expect(activate).toHaveBeenCalledWith('valid-token');
    expect(me).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Email verified');
    expect(container.textContent).toContain('Continue to Ember');
  });

  it('confirms an email change through its dedicated link and refreshes the user', async () => {
    window.history.replaceState({}, '', '/confirm-email-change?token=email-change-token');
    const confirmEmailChange = vi.spyOn(api, 'confirmEmailChange').mockResolvedValue({
      ...user,
      email: 'new-writer@example.com',
    });
    const me = vi.spyOn(api, 'me').mockResolvedValue({
      ...user,
      email: 'new-writer@example.com',
    });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
    });

    expect(confirmEmailChange).toHaveBeenCalledWith('email-change-token');
    expect(me).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Email change confirmed');
    expect(container.textContent).toContain('Continue to Ember');
  });

  const clickButton = (container: HTMLElement, text: string) => act(async () => {
    [...container.querySelectorAll('button')].find((el) => el.textContent === text)!.click();
  });

  it('shows success for a used activation link when the signed-in user is verified', async () => {
    window.history.replaceState({}, '', '/activate?token=used-token');
    vi.spyOn(api, 'activate').mockRejectedValue(
      new ApiError(400, 'invalid or expired activation token'),
    );
    vi.spyOn(api, 'me').mockResolvedValue(user);
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });

    expect(container.querySelector('h2')?.textContent).toBe('Email verified');
    expect(container.querySelector('.error')).toBeNull();
    expect(container.querySelector('button')?.textContent).toBe('Continue to Ember');
  });

  it.each([
    ['is unverified', () => Promise.resolve({ ...user, emailVerifiedAt: null }), 'main.app'],
    ['is signed out', () => Promise.reject(new ApiError(401, 'not authenticated')), 'main.bbs-landing'],
  ])('shows activation failure and a way into the app when the user %s', async (_case, me, landing) => {
    window.history.replaceState({}, '', '/activate?token=expired-token');
    vi.spyOn(api, 'activate').mockRejectedValue(
      new ApiError(400, 'invalid or expired activation token'),
    );
    vi.spyOn(api, 'me').mockImplementation(me);
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => Uint8Array.of(0x48).buffer,
    }));
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });

    expect(container.querySelector('h2')?.textContent).toBe('Activation failed');
    expect(container.querySelector('.error')?.textContent).toBe('invalid or expired activation token');
    expect(container.textContent).toContain('You can request a new link after logging in.');

    await clickButton(container, 'Continue to Ember');
    expect(window.location.pathname + window.location.search).toBe('/');
    expect(container.querySelector(landing)).not.toBeNull();
  });

  it('shows email-change failure to a verified user with a way into the app', async () => {
    window.history.replaceState({}, '', '/confirm-email-change?token=used-token');
    vi.spyOn(api, 'confirmEmailChange').mockRejectedValue(
      new ApiError(400, 'invalid or expired email change token'),
    );
    vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });

    expect(container.querySelector('h2')?.textContent).toBe('Email change failed');
    expect(container.querySelector('.error')?.textContent).toBe('invalid or expired email change token');
    expect(container.textContent).not.toContain('request a new link');

    await clickButton(container, 'Continue to Ember');
    expect(window.location.pathname + window.location.search).toBe('/');
    expect(container.querySelector('main.app')).not.toBeNull();
  });

  it.each([
    ['post', '/', 'compose'],
    ['reply', '/posts/public-post', 'reply-compose'],
  ])('shows the %s form once a resend finds the email already verified', async (_form, path, name) => {
    window.history.replaceState({}, '', path);
    const me = vi.spyOn(api, 'me').mockResolvedValue({ ...user, emailVerifiedAt: null });
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    vi.spyOn(api, 'postDetail').mockResolvedValue({ post: publicPost, replies: [] });
    vi.spyOn(api, 'resendActivation').mockResolvedValue({ ...user, emailDelivery: 'not-needed' });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    expect(container.querySelector(`section.${name}.compose-notice`)).not.toBeNull();
    expect(container.querySelector(`form.${name}`)).toBeNull();

    await clickButton(container, 'Resend activation email');
    expect(container.querySelector(`form.${name}`)).not.toBeNull();
    expect(container.querySelector('.compose-notice')).toBeNull();
    expect(me).toHaveBeenCalledOnce();
  });

  it('opens the app signed in after a password reset and drops the token from the URL', async () => {
    window.history.replaceState({}, '', '/reset-password?token=reset-token');
    const resetPassword = vi.spyOn(api, 'resetPassword').mockResolvedValue(user);
    const me = vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    expect(me).not.toHaveBeenCalled();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      for (const input of container.querySelectorAll('input')) {
        setter.call(input, 'new-horse');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await act(async () => {
      container.querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(resetPassword).toHaveBeenCalledWith({ token: 'reset-token', newPassword: 'new-horse' });
    expect(window.location.pathname + window.location.search).toBe('/');
    expect(container.querySelector('main.app')?.textContent).toContain('@writer');
  });

  it('prompts anonymous visitors for auth on the messages route', async () => {
    window.history.replaceState({}, '', '/messages');
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    const messages = vi.spyOn(api, 'messages');
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('form.auth')).not.toBeNull();
    expect(container.textContent).toContain('Log in');
    expect(messages).not.toHaveBeenCalled();
  });

  it('automatically browses anonymously before prompting for a write', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    const createPost = vi.spyOn(api, 'createPost');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => Uint8Array.of(0x48).buffer,
      }),
    );
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('main.bbs-landing')).not.toBeNull();
    expect(container.querySelector('main.bbs-landing button')).toBeNull();
    expect(container.textContent).not.toContain('Log in or register');
    expect(container.textContent).not.toContain('Browse without an account');
    await act(async () => {
      vi.advanceTimersByTime(WELCOME_TRANSITION_DELAY_MS);
    });

    expect(container.querySelector('main.app')).not.toBeNull();
    expect(container.querySelector('form.auth')).toBeNull();
    expect(container.querySelector('main.app .compose-notice')).toBeNull();
    const login = Array.from(container.querySelectorAll<HTMLButtonElement>('main.app .topbar button'))
      .find((button) => button.textContent === 'Log in');
    expect(login).not.toBeUndefined();
    await act(async () => login?.click());

    expect(container.querySelector('form.auth')).not.toBeNull();
    expect(createPost).not.toHaveBeenCalled();
  });

  it('returns from the auth form to anonymous browsing without reloading', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => Uint8Array.of(0x48).buffer,
      }),
    );
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(WELCOME_TRANSITION_DELAY_MS);
    });
    const login = Array.from(container.querySelectorAll<HTMLButtonElement>('main.app .topbar button'))
      .find((button) => button.textContent === 'Log in');
    await act(async () => login?.click());
    expect(container.querySelector('form.auth')).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(WELCOME_TRANSITION_DELAY_MS + 500));
    expect(container.querySelector('form.auth')).not.toBeNull();

    const browse = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === 'Browse without an account');
    await act(async () => browse?.click());

    expect(container.querySelector('form.auth')).toBeNull();
    expect(container.querySelector('main.app')).not.toBeNull();
  });

  it.each([
    ['post', '/posts/public-post', 'A public post'],
    ['profile', '/@author', 'Public Author'],
    ['topic', '/topic/ember', '#ember'],
    ['search', '/search?q=ember', 'Results for “ember”'],
  ])('renders anonymous %s deep links directly', async (_kind, pathname, expectedText) => {
    window.history.replaceState({}, '', pathname);
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    if (pathname.startsWith('/posts/')) {
      vi.spyOn(api, 'postDetail').mockResolvedValue({ post: publicPost, replies: [] });
    } else if (pathname.startsWith('/@')) {
      vi.spyOn(api, 'profile').mockResolvedValue(publicProfile);
      vi.spyOn(api, 'profilePosts').mockResolvedValue({ posts: [], nextCursor: null });
    } else if (pathname.startsWith('/topic/')) {
      vi.spyOn(api, 'topicPosts').mockResolvedValue({ posts: [], nextCursor: null });
    } else {
      vi.spyOn(api, 'search').mockResolvedValue({ posts: [], users: [], nextCursor: null });
    }
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('main.bbs-landing')).toBeNull();
    expect(container.querySelector('form.auth')).toBeNull();
    expect(container.textContent).toContain(expectedText);
  });

  it('shows Settings in the signed-in main navigation and renders the protected route', async () => {
    const me = vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [], nextCursor: null });
    vi.spyOn(api, 'apiKeys').mockResolvedValue({ apiKeys: [] });
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(me).toHaveBeenCalledOnce();
    expect(container.querySelector('a[href="/settings"]')?.textContent).toBe('Settings');

    await act(async () => {
      window.history.replaceState({}, '', '/settings');
      root?.render(<App />);
      await Promise.resolve();
    });
    expect(container.querySelector('form.settings-form')).not.toBeNull();
    expect(container.querySelector('form.auth')).toBeNull();
    container.remove();
  });

  it('puts a new post at the top of whichever view is open', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'timeline').mockResolvedValue({
      posts: [{ ...publicPost, id: 'followed', text: 'A followed post' }],
      nextCursor: null,
    });
    vi.spyOn(api, 'everyoneTimeline').mockResolvedValue({ posts: [publicPost], nextCursor: null });
    vi.spyOn(api, 'createPost').mockImplementation(async (text) => ({ ...publicPost, id: text, text }));
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    const compose = async (text: string) => {
      const textarea = container.querySelector<HTMLTextAreaElement>('.compose textarea')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(textarea, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        container.querySelector('form.compose')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    };
    const texts = () => [...container.querySelectorAll('.post .body')].map((el) => el.textContent);

    await compose('From Following');
    expect(texts()).toEqual(['From Following', 'A followed post']);

    await act(async () => {
      [...container.querySelectorAll('button')].find((el) => el.textContent === 'Everyone')!.click();
    });
    await compose('From Everyone');
    expect(texts()).toEqual(['From Everyone', 'A public post']);
  });

  const renderHome = async () => {
    vi.spyOn(api, 'timeline').mockResolvedValue({ posts: [publicPost], nextCursor: null });
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
    });
    return container;
  };
  const messagesLink = (container: HTMLElement) =>
    container.querySelector('.topbar a[href="/messages"]')?.textContent;

  it('shows the total unread count in the home page Messages link', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    const messages = vi.spyOn(api, 'messages').mockResolvedValue({
      conversations: [conversation('ada', 2), conversation('grace', 1)],
    });

    const container = await renderHome();

    expect(messagesLink(container)).toBe('Messages (3)');
    expect(messages).toHaveBeenCalledOnce();
  });

  it('shows a plain Messages link while loading and with nothing unread', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    let resolve!: (list: MessageList) => void;
    const messages = vi.spyOn(api, 'messages')
      .mockReturnValue(new Promise((done) => { resolve = done; }));

    const container = await renderHome();
    expect(messages).toHaveBeenCalledOnce();
    expect(messagesLink(container)).toBe('Messages');

    await act(async () => resolve({ conversations: [conversation('ada', 0)] }));
    expect(messagesLink(container)).toBe('Messages');
  });

  it('keeps the home page working when the unread count fails to load', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'messages').mockRejectedValue(new ApiError(500, 'internal error'));
    const createPost = vi.spyOn(api, 'createPost')
      .mockResolvedValue({ ...publicPost, id: 'new-post', text: 'Still posting' });

    const container = await renderHome();
    expect(messagesLink(container)).toBe('Messages');
    expect(container.querySelector('.error')).toBeNull();

    await act(async () => {
      const textarea = container.querySelector<HTMLTextAreaElement>('.compose textarea')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        .call(textarea, 'Still posting');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector('form.compose')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createPost).toHaveBeenCalledOnce();
    expect([...container.querySelectorAll('.post .body')].map((el) => el.textContent))
      .toEqual(['Still posting', 'A public post']);
  });

  it('does not load messages for a visitor on the home page', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => Uint8Array.of(0x48).buffer,
    }));

    const container = await renderHome();
    await act(async () => {
      vi.advanceTimersByTime(WELCOME_TRANSITION_DELAY_MS);
    });

    expect(messagesLink(container)).toBe('Messages');
    expect(api.messages).not.toHaveBeenCalled();
  });

  it.each([
    ['a loaded count', false],
    ['a count that arrives late', true],
  ])('drops %s after logging out', async (_case, late) => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'logout').mockResolvedValue(undefined);
    let resolve!: (list: MessageList) => void;
    vi.spyOn(api, 'messages').mockReturnValue(new Promise((done) => { resolve = done; }));
    const load = () => act(async () => resolve({ conversations: [conversation('ada', 2)] }));

    const container = await renderHome();
    if (!late) {
      await load();
      expect(messagesLink(container)).toBe('Messages (2)');
    }
    await clickButton(container, 'Log out');
    if (late) await load();

    expect(container.querySelector('.topbar')?.textContent).toContain('Log in');
    expect(messagesLink(container)).toBe('Messages');
  });

  it('sends anonymous visitors on the settings route to auth without showing controls', async () => {
    window.history.replaceState({}, '', '/settings');
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('form.auth')).not.toBeNull();
    expect(container.querySelector('form.settings-form')).toBeNull();
    expect(container.textContent).toContain('Log in');
    container.remove();
  });
});
