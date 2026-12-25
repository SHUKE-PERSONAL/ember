// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type ActivationEmailResponse } from '../api';
import { AuthForm, AuthGate } from './AuthGate';

const user = {
  id: 'user-id',
  handle: 'login-user',
  displayName: 'Login User',
  email: 'login-user@example.com',
  bio: null,
  emailVerifiedAt: '2026-08-22T00:00:00.000Z',
  createdAt: '2026-08-22T00:00:00.000Z',
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('AuthForm', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
  });

  it('submits an email-or-handle identifier when logging in', async () => {
    const login = vi.spyOn(api, 'login').mockResolvedValue(user);
    const onAuthed = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<AuthForm onAuthed={onAuthed} />);
    });

    const identifier = container.querySelector<HTMLInputElement>('input[placeholder="email or handle"]');
    const password = container.querySelector<HTMLInputElement>('input[type="password"]');
    const form = container.querySelector('form');
    expect(identifier?.type).toBe('text');
    expect(identifier).not.toBeNull();
    expect(form).not.toBeNull();

    await act(async () => {
      setInputValue(identifier as HTMLInputElement, 'login-user');
      setInputValue(password as HTMLInputElement, 'correct-horse');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(login).toHaveBeenCalledWith({ identifier: 'login-user', password: 'correct-horse' });
    expect(onAuthed).toHaveBeenCalledWith(user);
    container.remove();
  });

  it.each([
    ['login', 840, 'Too many requests. Try again in 14 minutes.'],
    ['register', 3541, 'Too many requests. Try again in 60 minutes.'],
  ] as const)('shows how long to wait when %s is limited', async (method, retryAfterSeconds, text) => {
    vi.spyOn(api, method).mockRejectedValue(
      new ApiError(429, 'server text', { error: 'server text', retryAfterSeconds }),
    );
    const container = document.createElement('div');
    document.body.append(container);
    await act(async () => {
      root = createRoot(container);
      root.render(<AuthForm onAuthed={vi.fn()} />);
    });
    if (method === 'register') {
      const toggle = Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Need an account? Register');
      await act(async () => toggle?.click());
    }

    await act(async () => {
      container.querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(api[method]).toHaveBeenCalledOnce();
    expect(container.querySelector('.error')?.textContent).toBe(text);
    container.remove();
  });

  it('opens the reset request from the login form and comes back', async () => {
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(<AuthForm onAuthed={vi.fn()} />);
    });
    const click = (text: string) => act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === text)!.click();
    });

    await click('Forgot password?');
    expect(container.querySelector('h2')?.textContent).toBe('Reset your password');
    await click('Back to log in');
    expect(container.querySelector('h2')?.textContent).toBe('Log in');
  });

  it('keeps registration handle and email inputs separate', async () => {
    const register = vi.spyOn(api, 'register').mockResolvedValue({
      ...user,
      emailDelivery: 'sent',
    });
    const onAuthed = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<AuthForm onAuthed={onAuthed} />);
    });

    const toggle = container.querySelector<HTMLButtonElement>('button.link');
    await act(async () => {
      toggle?.click();
    });

    const handle = container.querySelector<HTMLInputElement>('input[placeholder="handle"]');
    const email = container.querySelector<HTMLInputElement>('input[placeholder="email"]');
    const password = container.querySelector<HTMLInputElement>('input[type="password"]');
    const form = container.querySelector('form');
    expect(handle).not.toBeNull();
    expect(email?.type).toBe('email');

    await act(async () => {
      setInputValue(handle as HTMLInputElement, 'login-user');
      setInputValue(email as HTMLInputElement, 'login-user@example.com');
      setInputValue(password as HTMLInputElement, 'correct-horse');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(register).toHaveBeenCalledWith({
      handle: 'login-user',
      email: 'login-user@example.com',
      password: 'correct-horse',
    });
    container.remove();
  });

  it('shows the server message for a rejected registration handle', async () => {
    const message = 'handle must be 1-30 characters: letters, numbers, "_" or "-"';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: message }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const onAuthed = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<AuthForm onAuthed={onAuthed} />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button.link')?.click();
    });
    await act(async () => {
      setInputValue(container.querySelector('input[placeholder="handle"]')!, 'j.doe');
      setInputValue(container.querySelector('input[placeholder="email"]')!, 'j.doe@example.com');
      setInputValue(container.querySelector('input[type="password"]')!, 'correct-horse');
      container
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('.error')?.textContent).toBe(message);
    });
    expect(onAuthed).not.toHaveBeenCalled();
    container.remove();
  });

  it('allows an unverified logged-in session to browse the app', async () => {
    const unverified = { ...user, emailVerifiedAt: null };
    vi.spyOn(api, 'me').mockResolvedValue(unverified);
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<AuthGate>{() => <p>app</p>}</AuthGate>);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('app');
    expect(container.textContent).not.toContain('Check your email');
    container.remove();
  });

  it('holds a newly registered unverified session on the check-email screen', async () => {
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    const registered: ActivationEmailResponse = {
      ...user,
      emailVerifiedAt: null,
      emailDelivery: 'logged',
    };
    const register = vi.spyOn(api, 'register').mockResolvedValue(registered);
    const resend = vi.spyOn(api, 'resendActivation').mockResolvedValue(registered);
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthGate unauthenticated={(showAuth) => <button onClick={showAuth}>enter</button>}>
          {() => <p>app</p>}
        </AuthGate>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button.link')?.click();
    });
    const handle = container.querySelector<HTMLInputElement>('input[placeholder="handle"]');
    const email = container.querySelector<HTMLInputElement>('input[placeholder="email"]');
    const password = container.querySelector<HTMLInputElement>('input[type="password"]');
    const form = container.querySelector('form');
    await act(async () => {
      setInputValue(handle as HTMLInputElement, 'login-user');
      setInputValue(email as HTMLInputElement, 'login-user@example.com');
      setInputValue(password as HTMLInputElement, 'correct-horse');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(register).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Check your email');
    expect(container.textContent).toContain('Activation link logged for development; check the server logs.');
    expect(container.textContent).not.toContain('We sent an activation link');
    expect(container.textContent).not.toContain('app');
    const button = Array.from(container.querySelectorAll('button'))
      .find((candidate) => candidate.textContent === 'Resend activation email');
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(resend).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Activation link logged for development; check the server logs.');
    container.remove();
  });

  it('enters the public shell without a session', async () => {
    vi.spyOn(api, 'me').mockRejectedValue(new Error('not authenticated'));
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthGate
          unauthenticated={(_showAuth, browse) => <button onClick={browse}>Browse</button>}
        >
          {(currentUser) => <p>{currentUser ? currentUser.handle : 'public shell'}</p>}
        </AuthGate>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
    });

    expect(container.textContent).toContain('public shell');
    container.remove();
  });

  it('returns a logged-out session directly to the public shell', async () => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'logout').mockResolvedValue(undefined);
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthGate>
          {(currentUser, logout) => currentUser ? (
            <button type="button" onClick={logout}>Log out</button>
          ) : (
            <p>public shell</p>
          )}
        </AuthGate>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('public shell');
    expect(container.querySelector('form.auth')).toBeNull();
    container.remove();
  });

  it.each([
    ['not authenticated', 'Your session ended. Log in to continue.public shell'],
    ['invalid current password', 'signed in'],
  ])('after a 401 "%s" shows: %s', async (error, shown) => {
    vi.spyOn(api, 'me').mockResolvedValue(user);
    const logout = vi.spyOn(api, 'logout');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error }), { status: 401 }),
    );
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthGate unauthenticated={() => <p>welcome</p>}>
          {(currentUser) => <p>{currentUser ? 'signed in' : 'public shell'}</p>}
        </AuthGate>,
      );
    });
    expect(container.textContent).toBe('signed in');

    await act(async () => {
      await expect(api.like('post-id')).rejects.toMatchObject({ status: 401, message: error });
    });

    expect(container.textContent).toBe(shown);
    expect(logout).not.toHaveBeenCalled();
  });

  it('shows the welcome screen when the first request finds no session', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'not authenticated' }), { status: 401 }),
    );
    const container = document.createElement('div');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AuthGate unauthenticated={() => <p>welcome</p>}>{() => <p>public shell</p>}</AuthGate>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toBe('welcome'));
  });
});

describe('registration whose activation mail fails', () => {
  const unverified = { ...user, emailVerifiedAt: null };
  const created = 'Your account was created, but we could not send the activation email.';
  let root: Root | undefined;
  let container: HTMLDivElement;

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
  });

  const click = (text: string) => act(async () => {
    Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === text)!.click();
  });

  // Registers through AuthGate. The first /api/me, on mount, finds no session.
  async function registerWith(error: ApiError) {
    vi.spyOn(api, 'register').mockRejectedValue(error);
    container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(<AuthGate>{() => <p>app</p>}</AuthGate>);
    });
    await click('Need an account? Register');
    await act(async () => {
      container.querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  function mockMe() {
    return vi.spyOn(api, 'me').mockRejectedValueOnce(new ApiError(401, 'not authenticated'));
  }

  const mailFailure = () => new ApiError(503, 'activation email unavailable');

  it('offers the resend and replaces the failure text once a mail is sent', async () => {
    mockMe().mockResolvedValueOnce(unverified);
    const resend = vi.spyOn(api, 'resendActivation')
      .mockRejectedValueOnce(mailFailure())
      .mockResolvedValueOnce({ ...unverified, emailDelivery: 'sent' })
      .mockRejectedValueOnce(new ApiError(429, 'activation resend throttled'));

    await registerWith(mailFailure());
    expect(container.querySelector('h2')?.textContent).toBe('Check your email');
    expect(container.textContent).toContain(created);
    expect(container.textContent).not.toMatch(/we sent|email sent/i);

    await click('Resend activation email');
    expect(container.textContent).toContain(created);
    expect(container.querySelector('.error')?.textContent).toBe('activation email unavailable');
    expect(container.textContent).not.toMatch(/we sent|email sent/i);

    await click('Resend activation email');
    expect(container.textContent).toContain(`We sent an activation link to ${user.email}.`);
    expect(container.textContent).not.toContain(created);
    expect(container.querySelector('.error')).toBeNull();

    await click('Resend activation email');
    expect(container.querySelector('.error')?.textContent).toBe('activation resend throttled');
    expect(container.textContent).toContain(`We sent an activation link to ${user.email}.`);
    expect(container.textContent).not.toContain(created);
    expect(resend).toHaveBeenCalledTimes(3);
  });

  it('opens the app when a resend finds the email already verified', async () => {
    mockMe().mockResolvedValueOnce(unverified);
    vi.spyOn(api, 'resendActivation').mockResolvedValue({ ...user, emailDelivery: 'not-needed' });

    await registerWith(mailFailure());
    expect(container.querySelector('h2')?.textContent).toBe('Check your email');

    await click('Resend activation email');
    expect(container.textContent).toBe('app');
  });

  it('keeps the form and points to login when the account cannot be loaded', async () => {
    const me = mockMe().mockRejectedValueOnce(new Error('network down'));

    await registerWith(mailFailure());

    expect(me).toHaveBeenCalledTimes(2);
    expect(container.querySelector('h2')?.textContent).toBe('Create account');
    expect(container.querySelector('.error')?.textContent).toBe(`${created} Log in to resend it.`);
  });

  it.each([
    [409, 'handle or email already in use'],
    [400, 'email must contain "@"'],
    [429, 'too many registrations'],
    [503, 'Service Unavailable'],
  ])('keeps the message of a %i "%s" on the form', async (status, message) => {
    const me = mockMe();

    await registerWith(new ApiError(status, message));

    expect(me).toHaveBeenCalledOnce();
    expect(container.querySelector('h2')?.textContent).toBe('Create account');
    expect(container.querySelector('.error')?.textContent).toBe(message);
  });
});
