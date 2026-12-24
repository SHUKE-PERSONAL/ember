// @vitest-environment happy-dom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type User } from '../api';
import { ForgotPasswordForm, ResetPasswordPage } from './PasswordReset';

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

const render = (node: ReactNode) => act(async () => root.render(node));

function fill(placeholder: string, value: string) {
  return act(async () => {
    const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const submit = () => act(async () => {
  container.querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
});

const click = (text: string) => act(async () => {
  Array.from(container.querySelectorAll('button'))
    .find((button) => button.textContent === text)!.click();
});

const errorText = () => container.querySelector('.error')?.textContent;

describe('ForgotPasswordForm', () => {
  it('requests a link without claiming that the account exists', async () => {
    const requestReset = vi.spyOn(api, 'requestPasswordReset').mockResolvedValue({ status: 'pending' });
    await render(<ForgotPasswordForm onBack={vi.fn()} />);

    await submit();
    expect(errorText()).toBe('Email is required.');
    expect(requestReset).not.toHaveBeenCalled();

    await fill('email', 'ada@example.com');
    await submit();
    expect(requestReset).toHaveBeenCalledExactlyOnceWith('ada@example.com');
    expect(container.textContent).toContain('If an account uses ada@example.com');
    expect(container.querySelector('form')).toBeNull();
  });

  it.each([
    [new ApiError(503, 'password reset email unavailable'), 'password reset email unavailable'],
    [new ApiError(429, 'x', { retryAfterSeconds: 840 }), 'Too many requests. Try again in 14 minutes.'],
    [new TypeError('network'), 'Could not request a reset link.'],
  ])('keeps the form and shows the error for %s', async (error, text) => {
    vi.spyOn(api, 'requestPasswordReset').mockRejectedValue(error);
    await render(<ForgotPasswordForm onBack={vi.fn()} />);
    await fill('email', 'ada@example.com');
    await submit();
    expect(errorText()).toBe(text);
    expect(container.querySelector('form')).not.toBeNull();
  });
});

describe('ResetPasswordPage', () => {
  it('checks the new password, saves it and reports success', async () => {
    const reset = vi.spyOn(api, 'resetPassword').mockResolvedValue({} as User);
    const onDone = vi.fn();
    await render(<ResetPasswordPage token="raw" onDone={onDone} />);

    await submit();
    expect(errorText()).toBe('New password is required.');
    await fill('new password', 'new-horse');
    await fill('confirm new password', 'other-horse');
    await submit();
    expect(errorText()).toBe('New passwords do not match.');
    expect(reset).not.toHaveBeenCalled();

    await fill('confirm new password', 'new-horse');
    await submit();
    expect(reset).toHaveBeenCalledExactlyOnceWith({ token: 'raw', newPassword: 'new-horse' });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('offers another link when the server rejects the token', async () => {
    vi.spyOn(api, 'resetPassword').mockRejectedValue(
      new ApiError(400, 'invalid or expired password reset token'),
    );
    const onDone = vi.fn();
    await render(<ResetPasswordPage token="used" onDone={onDone} />);
    await fill('new password', 'new-horse');
    await fill('confirm new password', 'new-horse');
    await submit();

    expect(container.textContent).toContain('This link does not work');
    expect(onDone).not.toHaveBeenCalled();
    await click('Request another link');
    expect(container.querySelector('input[type="email"]')).not.toBeNull();
    await click('Continue to Ember');
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('treats a link without a token as invalid', async () => {
    await render(<ResetPasswordPage token="" onDone={vi.fn()} />);
    expect(container.textContent).toContain('This link does not work');
  });

  it('keeps the form after a server error', async () => {
    vi.spyOn(api, 'resetPassword').mockRejectedValue(new ApiError(500, 'internal server error'));
    await render(<ResetPasswordPage token="raw" onDone={vi.fn()} />);
    await fill('new password', 'new-horse');
    await fill('confirm new password', 'new-horse');
    await submit();
    expect(errorText()).toBe('internal server error');
    expect(container.querySelector('form')).not.toBeNull();
  });
});
