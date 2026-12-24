// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, type ApiKeyList, type User } from '../api';
import { Settings } from './Settings';

const user: User = {
  id: 'user-id',
  handle: 'settings-user',
  displayName: 'Settings User',
  email: 'settings-user@example.com',
  bio: null,
  emailVerifiedAt: '2026-08-22T00:00:00.000Z',
  createdAt: '2026-08-22T00:00:00.000Z',
};

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Settings', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function renderSettings(
    apiKeys: Promise<ApiKeyList> = Promise.resolve({ apiKeys: [] }),
    settingsUser: User = user,
  ) {
    const container = document.createElement('div');
    document.body.append(container);
    vi.spyOn(api, 'apiKeys').mockReturnValue(apiKeys);
    act(() => {
      root = createRoot(container);
      root.render(<Settings user={settingsUser} logout={vi.fn()} />);
    });
    return container;
  }

  it('says what a password change signs out', () => {
    const container = renderSettings();
    expect(container.querySelector('form')?.textContent).toContain(
      'Changing your password signs out your other devices. API keys keep working; revoke them separately below.',
    );
    container.remove();
  });

  it('rejects mismatched confirmation before calling the API', async () => {
    const changePassword = vi.spyOn(api, 'changePassword');
    const container = renderSettings();
    const form = container.querySelector('form');

    await act(async () => {
      setInputValue(container.querySelector('#current-password') as HTMLInputElement, 'old-pass');
      setInputValue(container.querySelector('#new-password') as HTMLInputElement, 'new-pass');
      setInputValue(container.querySelector('#confirm-password') as HTMLInputElement, 'different-pass');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(changePassword).not.toHaveBeenCalled();
    expect(container.textContent).toContain('New passwords do not match.');
    container.remove();
  });

  it('shows success and clears the form after changing the password', async () => {
    const changePassword = vi.spyOn(api, 'changePassword').mockResolvedValue(undefined);
    const container = renderSettings();
    const form = container.querySelector('form');

    await act(async () => {
      setInputValue(container.querySelector('#current-password') as HTMLInputElement, 'old-pass');
      setInputValue(container.querySelector('#new-password') as HTMLInputElement, 'new-pass');
      setInputValue(container.querySelector('#confirm-password') as HTMLInputElement, 'new-pass');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(changePassword).toHaveBeenCalledWith({ currentPassword: 'old-pass', newPassword: 'new-pass' });
    expect(container.textContent).toContain('Password changed successfully.');
    expect((container.querySelector('#current-password') as HTMLInputElement).value).toBe('');
    expect((container.querySelector('#new-password') as HTMLInputElement).value).toBe('');
    expect((container.querySelector('#confirm-password') as HTMLInputElement).value).toBe('');
    container.remove();
  });

  it('shows a safe API error without leaving the settings page', async () => {
    vi.spyOn(api, 'changePassword').mockRejectedValue(new ApiError(401, 'invalid current password'));
    const container = renderSettings();
    const form = container.querySelector('form');

    await act(async () => {
      setInputValue(container.querySelector('#current-password') as HTMLInputElement, 'wrong-pass');
      setInputValue(container.querySelector('#new-password') as HTMLInputElement, 'new-pass');
      setInputValue(container.querySelector('#confirm-password') as HTMLInputElement, 'new-pass');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain('invalid current password');
    expect(container.querySelector('form.settings-form')).not.toBeNull();
    container.remove();
  });

  function profileFields(container: HTMLElement) {
    const name = container.querySelector('#display-name') as HTMLInputElement;
    const bio = container.querySelector('#bio') as HTMLTextAreaElement;
    return { name, bio, form: name.form! };
  }

  it('shows the current name and bio, and the stored values after saving', async () => {
    const current = { ...user, bio: 'Old bio' };
    const updateMe = vi.spyOn(api, 'updateMe')
      .mockResolvedValue({ ...current, displayName: 'New Name', bio: 'New bio' });
    const container = renderSettings(undefined, current);
    const { name, bio, form } = profileFields(container);
    expect(name.value).toBe('Settings User');
    expect(bio.value).toBe('Old bio');

    await act(async () => {
      setInputValue(name, '  New Name ');
      setInputValue(bio, 'New bio\n');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(updateMe).toHaveBeenCalledWith({ displayName: '  New Name ', bio: 'New bio\n' });
    expect(form.querySelector('[role="status"]')?.textContent).toBe('Profile saved.');
    expect(name.value).toBe('New Name');
    expect(bio.value).toBe('New bio');
    container.remove();
  });

  it('sends only the edited field, compared with the last saved values', async () => {
    const longName = 'x'.repeat(80);
    const current = { ...user, displayName: longName };
    const updateMe = vi.spyOn(api, 'updateMe')
      .mockResolvedValueOnce({ ...current, bio: 'First' })
      .mockResolvedValueOnce({ ...current, bio: null });
    const container = renderSettings(undefined, current);
    const { bio, form } = profileFields(container);

    for (const value of ['First', '']) {
      await act(async () => setInputValue(bio, value));
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    }

    expect(updateMe.mock.calls).toEqual([[{ bio: 'First' }], [{ bio: '' }]]);
    expect(bio.value).toBe('');
    container.remove();
  });

  it('keeps the typed profile text and shows the error when saving fails', async () => {
    const error = 'displayName must be at most 50 characters';
    vi.spyOn(api, 'updateMe').mockRejectedValue(new ApiError(400, error));
    const container = renderSettings();
    const { name, bio, form } = profileFields(container);
    const typedName = 'n'.repeat(51);

    await act(async () => {
      setInputValue(name, typedName);
      setInputValue(bio, 'Typed bio');
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(form.querySelector('[role="alert"]')?.textContent).toBe(error);
    expect(form.querySelector('[role="status"]')).toBeNull();
    expect(name.value).toBe(typedName);
    expect(bio.value).toBe('Typed bio');
    container.remove();
  });

  it('renders the current email and rejects mismatched email confirmation locally', async () => {
    const changeEmail = vi.spyOn(api, 'changeEmail');
    const container = renderSettings();
    const form = container.querySelector('form.email-change-form');

    expect(container.textContent).toContain('settings-user@example.com');
    await act(async () => {
      setInputValue(container.querySelector('#email-current-password') as HTMLInputElement, 'old-pass');
      setInputValue(container.querySelector('#new-email') as HTMLInputElement, 'new@example.com');
      setInputValue(container.querySelector('#confirm-email') as HTMLInputElement, 'different@example.com');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(changeEmail).not.toHaveBeenCalled();
    expect(container.textContent).toContain('New email addresses do not match.');
    container.remove();
  });

  it('shows a pending email-change success and clears its form', async () => {
    const changeEmail = vi.spyOn(api, 'changeEmail').mockResolvedValue({ status: 'pending' });
    const container = renderSettings();
    const form = container.querySelector('form.email-change-form');

    await act(async () => {
      setInputValue(container.querySelector('#email-current-password') as HTMLInputElement, 'old-pass');
      setInputValue(container.querySelector('#new-email') as HTMLInputElement, 'new@example.com');
      setInputValue(container.querySelector('#confirm-email') as HTMLInputElement, 'new@example.com');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(changeEmail).toHaveBeenCalledWith({
      currentPassword: 'old-pass',
      newEmail: 'new@example.com',
    });
    expect(container.textContent).toContain('Email change pending. Check new@example.com');
    expect((container.querySelector('#email-current-password') as HTMLInputElement).value).toBe('');
    expect((container.querySelector('#new-email') as HTMLInputElement).value).toBe('');
    expect((container.querySelector('#confirm-email') as HTMLInputElement).value).toBe('');
    container.remove();
  });

  it('shows a safe email-change API error', async () => {
    vi.spyOn(api, 'changeEmail').mockRejectedValue(
      new ApiError(503, 'activation email unavailable'),
    );
    const container = renderSettings();
    const form = container.querySelector('form.email-change-form');

    await act(async () => {
      setInputValue(container.querySelector('#email-current-password') as HTMLInputElement, 'old-pass');
      setInputValue(container.querySelector('#new-email') as HTMLInputElement, 'new@example.com');
      setInputValue(container.querySelector('#confirm-email') as HTMLInputElement, 'new@example.com');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain('activation email unavailable');
    expect(container.querySelector('form.email-change-form')).not.toBeNull();
    container.remove();
  });

  it('shows how long to wait when email changes are limited', async () => {
    vi.spyOn(api, 'changeEmail').mockRejectedValue(
      new ApiError(429, 'too many email changes', { retryAfterSeconds: 45 }),
    );
    const container = renderSettings();
    const form = container.querySelector('form.email-change-form');

    await act(async () => {
      setInputValue(container.querySelector('#email-current-password') as HTMLInputElement, 'old-pass');
      setInputValue(container.querySelector('#new-email') as HTMLInputElement, 'new@example.com');
      setInputValue(container.querySelector('#confirm-email') as HTMLInputElement, 'new@example.com');
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Too many requests. Try again in 45 seconds.');
    expect(container.querySelector('form.email-change-form')).not.toBeNull();
    container.remove();
  });

  it('loads API-key metadata without rendering legacy scopes', async () => {
    const apiKeys = Promise.resolve({
      apiKeys: [{
        id: 'key-id',
        name: 'HappyNotes sync',
        scopes: 'posts:write',
        expiresAt: '2027-01-01T00:00:00.000Z',
        lastUsedAt: null,
        createdAt: '2026-08-22T00:00:00.000Z',
      }],
    });
    const container = renderSettings(apiKeys);
    expect(container.textContent).toContain('Loading API keys…');

    await act(async () => {
      await apiKeys;
    });

    expect(container.textContent).toContain('HappyNotes sync');
    expect(container.textContent).not.toContain('Scopes');
    expect(container.textContent).not.toContain('posts:write');
    expect(container.querySelector('.api-key-list')).not.toBeNull();
    container.remove();
  });

  it('rejects an empty API-key name before calling the API', async () => {
    const createApiKey = vi.spyOn(api, 'createApiKey');
    const container = renderSettings();

    await act(async () => {
      container.querySelector('form.api-key-form')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(createApiKey).not.toHaveBeenCalled();
    expect(container.textContent).toContain('API key name is required.');
    container.remove();
  });

  it('shows and then dismisses the plaintext key without adding it to the list', async () => {
    const createApiKey = vi.spyOn(api, 'createApiKey').mockResolvedValue({
      id: 'created-key',
      name: 'Agent sync',
      scopes: 'posts:write',
      expiresAt: null,
      lastUsedAt: null,
      createdAt: '2026-08-22T00:00:00.000Z',
      key: 'emb_one-time-secret',
    });
    const container = renderSettings();

    await act(async () => {
      setInputValue(container.querySelector('#api-key-name') as HTMLInputElement, 'Agent sync');
      container.querySelector('form.api-key-form')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(createApiKey).toHaveBeenCalledTimes(1);
    expect(createApiKey.mock.calls[0]?.[0]).toStrictEqual({ name: 'Agent sync' });
    expect(container.querySelector('#api-key-scopes')).toBeNull();
    expect((container.querySelector('.api-key-secret-value') as HTMLInputElement).value)
      .toBe('emb_one-time-secret');
    expect(container.textContent).toContain('API key created. Copy the secret now; it will not be shown again.');
    expect(container.querySelector('.api-key-list')?.textContent).not.toContain('emb_one-time-secret');

    const dismiss = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Dismiss secret'));
    act(() => dismiss?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('.api-key-secret-value')).toBeNull();
    expect(container.textContent).not.toContain('emb_one-time-secret');
    container.remove();
  });

  it('sends the picked expiry as UTC, read in the time zone of the user', async () => {
    vi.stubEnv('TZ', 'Pacific/Auckland');
    const createApiKey = vi.spyOn(api, 'createApiKey').mockResolvedValue({
      id: 'created-key',
      name: 'Agent sync',
      scopes: '',
      expiresAt: '2026-12-30T21:00:00.000Z',
      lastUsedAt: null,
      createdAt: '2026-08-22T00:00:00.000Z',
      key: 'emb_one-time-secret',
    });
    const container = renderSettings();

    await act(async () => {
      setInputValue(container.querySelector('#api-key-name') as HTMLInputElement, 'Agent sync');
      setInputValue(container.querySelector('#api-key-expires-at') as HTMLInputElement, '2026-12-31T10:00');
      container.querySelector('form.api-key-form')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(createApiKey).toHaveBeenCalledTimes(1);
    expect(createApiKey).toHaveBeenCalledWith({
      name: 'Agent sync',
      expiresAt: '2026-12-30T21:00:00.000Z',
    });
    container.remove();
  });

  it('rejects an expiry that is not a valid date before calling the API', async () => {
    const createApiKey = vi.spyOn(api, 'createApiKey');
    const container = renderSettings();
    // Browsers accept years over four digits here, but happy-dom's setter blanks them.
    const expiresAt = container.querySelector('#api-key-expires-at') as HTMLInputElement;
    Object.defineProperty(expiresAt, 'value', { writable: true, value: '20266-12-31T10:00' });

    await act(async () => {
      expiresAt.dispatchEvent(new Event('input', { bubbles: true }));
      setInputValue(container.querySelector('#api-key-name') as HTMLInputElement, 'Agent sync');
      container.querySelector('form.api-key-form')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(createApiKey).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Expiry date is not valid.');
    container.remove();
  });

  it('confirms and removes a listed key after successful revocation', async () => {
    const listed = Promise.resolve({
      apiKeys: [{
        id: 'key-id',
        name: 'Agent sync',
        scopes: 'posts:write',
        expiresAt: null,
        lastUsedAt: null,
        createdAt: '2026-08-22T00:00:00.000Z',
      }],
    });
    const revokeApiKey = vi.spyOn(api, 'revokeApiKey').mockResolvedValue(undefined);
    const confirm = vi.fn().mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
    const container = renderSettings(listed);

    await act(async () => {
      await listed;
    });
    const revoke = container.querySelector('button.api-key-revoke');
    await act(async () => {
      revoke?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(confirm).toHaveBeenCalledWith('Revoke the API key “Agent sync”?');
    expect(revokeApiKey).toHaveBeenCalledWith('key-id');
    expect(container.querySelector('.api-key-list')).toBeNull();
    expect(container.textContent).toContain('No API keys yet.');
    container.remove();
  });

  it('keeps the listed key and shows a safe error when revocation fails', async () => {
    const listed = Promise.resolve({
      apiKeys: [{
        id: 'key-id',
        name: 'Agent sync',
        scopes: 'posts:write',
        expiresAt: null,
        lastUsedAt: null,
        createdAt: '2026-08-22T00:00:00.000Z',
      }],
    });
    vi.spyOn(api, 'revokeApiKey').mockRejectedValue(new ApiError(404, 'API key not found'));
    const confirm = vi.fn().mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
    const container = renderSettings(listed);

    await act(async () => {
      await listed;
    });
    await act(async () => {
      container.querySelector('button.api-key-revoke')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(container.querySelector('.api-key-list')).not.toBeNull();
    expect(container.textContent).toContain('API key not found');
    container.remove();
  });
});
