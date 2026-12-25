// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type Post, type User } from './api';
import App from './App';
import { clearDrafts } from './lib/drafts';

const NOTICE = 'Your session ended. Log in to continue.';
const TEXT = '  Unsent text\nwith a second line ';

const account = (handle: string): User => ({
  id: `${handle}-id`,
  handle,
  displayName: handle,
  email: `${handle}@example.com`,
  bio: null,
  emailVerifiedAt: '2026-08-22T00:00:00.000Z',
  createdAt: '2026-08-22T00:00:00.000Z',
});

const post = (id: string, text: string): Post => ({
  id,
  text,
  replyToId: null,
  replyTo: null,
  repostOfId: null,
  createdAt: '2026-08-22T00:00:00.000Z',
  author: account('author'),
  likeCount: 0,
  liked: false,
  reposted: false,
  repostOf: null,
});

const FORMS = [
  ['post', '/', '/api/posts'],
  ['reply', '/posts/one', '/api/posts/one/reply'],
  ['private message', '/messages/ada', '/api/messages/ada'],
] as const;

describe('a session that ends while the page is open', () => {
  let root: Root;
  let container: HTMLDivElement;
  // The server's side: who the session cookie belongs to, and what was sent.
  let session: User | null;
  let sent: { path: string; text: string }[];
  let logoutFails: boolean;

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  function serve(path: string, method: string, body: { identifier?: string; text?: string }) {
    if (path === '/api/auth/login') {
      session = account(body.identifier!);
      return json(session);
    }
    if (path === '/api/auth/logout') {
      session = null;
      if (logoutFails) return json({ error: 'not authenticated' }, 401);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && path.startsWith('/api/timeline')) return json({ posts: [], nextCursor: null });
    if (method === 'GET' && path.startsWith('/api/posts/')) {
      return json({ post: post(path.split('/')[3], 'A public post'), replies: [] });
    }
    if (!path.startsWith('/api/')) return new Response(null, { status: 404 });
    if (!session) return json({ error: 'not authenticated' }, 401);
    if (path === '/api/me') return json(session);
    if (method === 'GET' && path === '/api/messages') return json({ conversations: [] });
    if (method === 'GET') return json({ participant: account(path.split('/')[3]), messages: [] });
    sent.push({ path, text: body.text! });
    return json(path.startsWith('/api/messages/')
      ? { id: 'sent', sender: session, recipient: account('ada'), text: body.text, createdAt: post('', '').createdAt, readAt: null }
      : post('sent', body.text!));
  }

  beforeEach(() => {
    session = account('writer');
    sent = [];
    logoutFails = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
      serve(String(input), init?.method ?? 'GET', init?.body ? JSON.parse(String(init.body)) : {}));
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    clearDrafts();
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
  });

  // Shows a route in the page that is already loaded, so memory is kept.
  const open = async (path: string) => {
    window.history.replaceState({}, '', path);
    await act(async () => root.render(<App />));
    await settle();
  };
  const settle = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const box = () => container.querySelector('textarea');
  const notice = () => container.querySelector('[role="status"]')?.textContent;
  const click = async (text: string) => {
    await act(async () => {
      [...container.querySelectorAll('button')].find((el) => el.textContent === text)!.click();
    });
    await settle();
  };
  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = async () => {
    await act(async () => {
      container.querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
  };
  const openLogin = async () => {
    if (!container.querySelector('form.auth')) await click('Log in');
    expect(container.querySelector('form.auth')).not.toBeNull();
  };
  const logIn = async (handle: string) => {
    await openLogin();
    await type(container.querySelector('input')!, handle);
    await submit();
  };
  // Types text and sends it after the session has ended.
  const loseSession = async (path: string) => {
    await open(path);
    await type(box()!, TEXT);
    session = null;
    await submit();
    expect(sent).toEqual([]);
    expect(box()).toBeNull();
  };

  it.each(FORMS)('gives an unsent %s back after the same user logs in', async (_form, path, endpoint) => {
    await loseSession(path);
    await logIn('writer');
    expect(box()?.value).toBe(TEXT);

    await submit();
    expect(sent).toEqual([{ path: endpoint, text: TEXT }]);
    expect(box()?.value).toBe('');
  });

  it.each(FORMS)('does not show an unsent %s to another user', async (_form, path) => {
    await loseSession(path);
    await logIn('other');
    expect(container.textContent).toContain('@other');
    expect(box()?.value).toBe('');
  });

  it.each(FORMS)('discards a %s once it is sent', async (_form, path) => {
    await open(path);
    await type(box()!, TEXT);
    await submit();
    expect(sent).toHaveLength(1);

    session = null;
    await act(async () => {
      await expect(api.me()).rejects.toMatchObject({ status: 401 });
    });
    await logIn('writer');
    expect(box()?.value).toBe('');
  });

  it.each(FORMS)('discards an unsent %s on "Log out"', async (_form, path) => {
    await open(path);
    await type(box()!, TEXT);
    await click('Log out');
    await logIn('writer');
    expect(box()?.value).toBe('');
  });

  it.each([
    ['post', '/posts/one', '/posts/two'],
    ['person', '/messages/ada', '/messages/grace'],
    ['form', '/', '/posts/one'],
  ])('keeps a draft away from another %s', async (_target, path, otherPath) => {
    await open(path);
    await type(box()!, TEXT);
    await open(otherPath);
    expect(box()?.value).toBe('');
    await open(path);
    expect(box()?.value).toBe(TEXT);
  });

  it.each(FORMS)('says so when a %s finds the session ended, until login', async (_form, path) => {
    await loseSession(path);
    expect(notice()).toBe(NOTICE);
    await openLogin();
    expect(notice()).toBe(NOTICE);
    await logIn('writer');
    expect(notice()).toBeUndefined();

    await click('Log out');
    expect(notice()).toBeUndefined();
  });

  it.each([
    ['succeeds', false],
    ['finds the session ended', true],
  ])('shows no notice and keeps no text when "Log out" %s', async (_case, fails) => {
    logoutFails = fails;
    await open('/');
    await type(box()!, TEXT);
    await click('Log out');
    expect(notice()).toBeUndefined();
    await openLogin();
    expect(notice()).toBeUndefined();
    await logIn('writer');
    expect(box()?.value).toBe('');
  });

  it('shows no notice to a visitor who had no session', async () => {
    session = null;
    await open('/posts/one');
    expect(container.textContent).toContain('Log in to reply.');
    expect(notice()).toBeUndefined();
    await openLogin();
    expect(notice()).toBeUndefined();
  });
});
