// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Message, type MessageConversation, type User } from '../api';
import { Messages } from './Messages';

const user: User = {
  id: 'viewer-id',
  handle: 'viewer',
  displayName: 'Viewer',
  email: 'viewer@example.com',
  bio: null,
  emailVerifiedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const conversation: MessageConversation = {
  participant: { id: 'author-id', handle: 'author', displayName: 'Author' },
  lastMessage: {
    id: 'message-id',
    senderId: 'author-id',
    recipientId: 'viewer-id',
    createdAt: '2026-01-01T00:00:00.000Z',
    readAt: null,
  },
  unreadCount: 1,
};

const author = conversation.participant;
const viewer = { id: user.id, handle: user.handle, displayName: user.displayName };
const received: Message = {
  id: 'received-id',
  sender: author,
  recipient: viewer,
  text: 'Earlier message',
  createdAt: '2026-01-01T00:00:00.000Z',
  readAt: null,
};
const sent: Message = {
  id: 'sent-id',
  sender: viewer,
  recipient: author,
  text: 'My reply',
  createdAt: '2026-01-01T00:01:00.000Z',
  readAt: null,
};

describe('Messages', () => {
  let root: Root | undefined;

  async function renderThread() {
    const container = document.createElement('div');
    await act(async () => {
      root = createRoot(container);
      root.render(<Messages handle="author" user={user} logout={vi.fn()} />);
    });
    return container;
  }

  async function send(container: HTMLElement) {
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  function type(container: HTMLElement, value: string) {
    const textarea = container.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        value,
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function messageTexts(container: HTMLElement) {
    return [...container.querySelectorAll('.message > p')].map((p) => p.textContent);
  }

  afterEach(() => {
    act(() => root?.unmount());
    vi.restoreAllMocks();
  });

  it('renders metadata-only conversation summaries with unread state', async () => {
    vi.spyOn(api, 'messages').mockResolvedValue({ conversations: [conversation] });
    const container = document.createElement('div');
    document.body.append(container);

    await act(async () => {
      root = createRoot(container);
      root.render(<Messages handle={null} user={user} logout={vi.fn()} />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Author');
    expect(container.textContent).toContain('@author');
    expect(container.textContent).toContain('1 unread');
    expect(container.querySelector('a[href="/messages/author"]')).not.toBeNull();
    container.remove();
  });

  it('keeps the thread and draft when a send fails, and can send again', async () => {
    vi.spyOn(api, 'messages').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'messageThread').mockResolvedValue({ participant: author, messages: [received] });
    const sendMessage = vi
      .spyOn(api, 'sendMessage')
      .mockRejectedValueOnce(new ApiError(503, 'service unavailable'))
      .mockResolvedValueOnce(sent);
    const container = await renderThread();
    const draft = '  My reply\nwith a second line ';

    type(container, draft);
    await send(container);

    expect(container.querySelector('form .error')?.textContent).toBe('service unavailable');
    expect(messageTexts(container)).toEqual(['Earlier message']);
    expect(container.querySelector('textarea')?.value).toBe(draft);

    await send(container);

    expect(sendMessage.mock.calls).toEqual([['author', draft], ['author', draft]]);
    expect(messageTexts(container)).toEqual(['Earlier message', 'My reply']);
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(container.querySelector('.error')).toBeNull();
  });

  it('shows a sent message once without refetching the conversation list', async () => {
    const messages = vi.spyOn(api, 'messages').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'messageThread').mockResolvedValue({ participant: author, messages: [received] });
    vi.spyOn(api, 'sendMessage').mockResolvedValue(sent);
    const container = await renderThread();
    messages.mockClear();

    type(container, 'My reply');
    await send(container);

    expect(messageTexts(container)).toEqual(['Earlier message', 'My reply']);
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(messages).not.toHaveBeenCalled();
  });

  it('shows an error when the thread cannot be loaded', async () => {
    vi.spyOn(api, 'messages').mockResolvedValue({ conversations: [] });
    vi.spyOn(api, 'messageThread').mockRejectedValue(new Error('offline'));
    const container = await renderThread();

    expect(container.querySelector('.error')?.textContent).toBe('could not load messages');
    expect(container.querySelector('textarea')).toBeNull();
  });
});
