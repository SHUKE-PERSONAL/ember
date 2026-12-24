import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resendSend = vi.hoisted(() => vi.fn());

vi.mock('resend', () => ({
  Resend: vi.fn(function MockResend() {
    return { emails: { send: resendSend } };
  }),
}));

// These tests check many passwords. Real bcrypt hashes at the lowest cost keep
// them well inside the test timeout; verification is not mocked.
vi.mock('./password.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./password.js')>()),
  hashPassword: (plain: string) => bcrypt.hash(plain, 4),
}));

import bcrypt from 'bcryptjs';
import request from 'supertest';
import { prisma } from '../db.js';
import { createApp } from '../index.js';
import { createAuthLimits, RateLimiter } from './rateLimit.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

// Only Date is faked: Prisma and supertest need real timers.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RateLimiter', () => {
  it('allows max events in any window and reports the wait', () => {
    const limiter = new RateLimiter(2, 10 * SECOND);
    expect(limiter.take('a')).toBe(0);
    advance(4 * SECOND);
    expect(limiter.take('a')).toBe(0);
    expect(limiter.take('a')).toBe(6);
    expect(limiter.take('b')).toBe(0);

    advance(6 * SECOND - 1);
    expect(limiter.take('a')).toBe(1);
    advance(1);
    // Only the first event has left the window.
    expect(limiter.take('a')).toBe(0);
    expect(limiter.take('a')).toBe(4);
  });

  it('removes an expired key that is never used again', () => {
    const limiter = new RateLimiter(2, 10 * SECOND);
    limiter.take('a');
    advance(10 * SECOND);
    limiter.take('b');
    expect(limiter.size).toBe(1);
  });

  it('ignores an old event of a live key and removes the key once it expires', () => {
    const limiter = new RateLimiter(2, 10 * SECOND);
    limiter.take('a');
    advance(9 * SECOND);
    limiter.take('b');
    advance(500);
    limiter.take('a');
    advance(600);
    limiter.take('c');
    expect(limiter.size).toBe(3);
    expect(limiter.take('a')).toBe(0);
    expect(limiter.take('a')).toBeGreaterThan(0);

    advance(10 * SECOND);
    limiter.take('d');
    expect(limiter.size).toBe(1);
  });

  it('gives a released event back and still removes the key within one more window', () => {
    const limiter = new RateLimiter(2, 10 * SECOND);
    limiter.take('a');
    advance(8 * SECOND);
    limiter.take('b');
    limiter.take('a');
    limiter.release('a');
    expect(limiter.take('a')).toBe(0);
    limiter.release('a');

    // The event left in "a" has expired, but "b" is ahead of it and has not.
    advance(2 * SECOND);
    limiter.take('c');
    expect(limiter.size).toBe(3);
    advance(8 * SECOND);
    limiter.take('c');
    expect(limiter.size).toBe(1);
  });

  it('forgets a key when its only event is released or the key is cleared', () => {
    const limiter = new RateLimiter(2, 10 * SECOND);
    limiter.take('a');
    limiter.release('a');
    limiter.take('b');
    limiter.take('b');
    limiter.clear('b');
    limiter.release('b');
    expect(limiter.size).toBe(0);
  });
});

describe('auth limits', () => {
  let app: ReturnType<typeof createApp>;

  // Trusting the proxy lets a test choose its client address.
  beforeEach(() => {
    app = createApp();
    app.set('trust proxy', 1);
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('RESEND_API_KEY', 'resend-test-key');
    resendSend.mockReset();
    resendSend.mockResolvedValue({ data: { id: 'email-id' }, error: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function register(handle: string, agent = request.agent(app), address = '192.0.2.1') {
    return agent.post('/api/auth/register').set('X-Forwarded-For', address).send({
      handle,
      email: `${handle}@example.com`,
      password: 'correct-horse',
    });
  }

  function login(identifier: string, password: string, address = '192.0.2.1') {
    return request(app).post('/api/auth/login').set('X-Forwarded-For', address)
      .send({ identifier, password });
  }

  async function failLogins(count: number, identifier: string, address?: string) {
    for (let i = 0; i < count; i++) {
      expect((await login(identifier, 'wrong-horse', address)).status).toBe(401);
    }
  }

  describe('login', () => {
    it('refuses the 11th attempt until the window passes and keeps sessions working', async () => {
      const agent = request.agent(app);
      expect((await register('ada', agent)).status).toBe(201);
      expect((await register('grace')).status).toBe(201);
      await failLogins(10, 'ada');

      const limited = await login('ada', 'correct-horse');
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'too many failed logins', retryAfterSeconds: 15 * 60 });
      expect(limited.headers['set-cookie']).toBeUndefined();
      expect((await login('grace', 'correct-horse')).status).toBe(200);
      expect((await login('ada', 'correct-horse', '192.0.2.2')).status).toBe(200);
      expect((await agent.get('/api/me')).status).toBe(200);

      advance(15 * MINUTE - 1);
      expect((await login('ada', 'correct-horse')).status).toBe(429);
      advance(1);
      expect((await login('ada', 'correct-horse')).status).toBe(200);
    });

    it('clears the failures on success', async () => {
      await register('ada');
      await failLogins(9, 'ada');
      expect((await login('ada', 'correct-horse')).status).toBe(200);
      await failLogins(10, 'ada');
      expect((await login('ada', 'correct-horse')).status).toBe(429);
    });

    it('counts every spelling of an identifier towards one limit', async () => {
      await register('Ada');
      await failLogins(4, 'ada');
      await failLogins(3, 'ADA');
      await failLogins(3, 'ada ');
      for (const identifier of ['Ada', 'ada', 'ADA', 'ada ']) {
        expect((await login(identifier, 'correct-horse')).status).toBe(429);
      }
    });

    it('does not let parallel guesses past the limit', async () => {
      await register('ada');
      const results = await Promise.all(
        Array.from({ length: 15 }, () => login('ada', 'wrong-horse')),
      );
      expect(results.filter((result) => result.status === 401)).toHaveLength(10);
      expect(results.filter((result) => result.status === 429)).toHaveLength(5);
    });

    it('keeps address and identifier apart in the key', async () => {
      await failLogins(10, '23', '10.0.0.1');
      expect((await login('23', 'wrong-horse', '10.0.0.1')).status).toBe(429);
      expect((await login('3', 'wrong-horse', '10.0.0.12')).status).toBe(401);
    });

    it('does not count an attempt that failed on a server error', async () => {
      await failLogins(9, 'nobody');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const lookup = vi.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(new Error('db down'));
      expect((await login('nobody', 'wrong-horse')).status).toBe(500);
      lookup.mockRestore();
      expect((await login('nobody', 'wrong-horse')).status).toBe(401);
      expect((await login('nobody', 'wrong-horse')).status).toBe(429);
    });
  });

  it('refuses the 11th registration request in an hour, counting rejected ones', async () => {
    for (let i = 0; i < 9; i++) expect((await register(`user-${i}`)).status).toBe(201);
    expect((await register('not valid')).status).toBe(400);
    expect(resendSend).toHaveBeenCalledTimes(9);

    const limited = await register('user-10');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'too many registrations', retryAfterSeconds: 60 * 60 });
    expect(await prisma.user.count()).toBe(9);
    expect(resendSend).toHaveBeenCalledTimes(9);
    expect((await register('elsewhere', undefined, '192.0.2.2')).status).toBe(201);

    advance(60 * MINUTE);
    expect((await register('user-10')).status).toBe(201);
  });

  describe('email change', () => {
    function changeEmail(
      agent: ReturnType<typeof request.agent>,
      newEmail: string,
      currentPassword = 'correct-horse',
    ) {
      return agent.post('/api/auth/change-email').send({ currentPassword, newEmail });
    }

    it('refuses a second mail for 60 seconds and keeps the first link valid', async () => {
      const agent = request.agent(app);
      const other = request.agent(app);
      await register('ada', agent);
      await register('grace', other);
      resendSend.mockClear();

      expect((await changeEmail(agent, 'first@example.com')).status).toBe(202);
      advance(20 * SECOND);
      const limited = await changeEmail(agent, 'second@example.com');
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'too many email changes', retryAfterSeconds: 40 });
      expect(resendSend).toHaveBeenCalledOnce();
      expect((await changeEmail(other, 'other@example.com')).status).toBe(202);

      const token = /token=([0-9a-f]+)/.exec(resendSend.mock.calls[0][0].text)?.[1];
      const confirmed = await agent.post('/api/auth/confirm-email-change').send({ token });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.email).toBe('first@example.com');

      advance(40 * SECOND);
      expect((await changeEmail(agent, 'second@example.com')).status).toBe(202);
    });

    it('does not start the wait on a wrong password, a failed send or a server error', async () => {
      const agent = request.agent(app);
      await register('ada', agent);

      expect((await changeEmail(agent, 'new@example.com', 'wrong-horse')).status).toBe(401);
      resendSend.mockRejectedValueOnce(new Error('provider request failed'));
      expect((await changeEmail(agent, 'new@example.com')).status).toBe(503);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const transaction = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('db down'));
      expect((await changeEmail(agent, 'new@example.com')).status).toBe(500);
      transaction.mockRestore();
      expect((await changeEmail(agent, 'new@example.com')).status).toBe(202);
    });
  });

  it('gives every app its own limits', () => {
    expect(createApp().locals.authLimits).not.toBe(app.locals.authLimits);
    expect(createAuthLimits().registrations.size).toBe(0);
  });
});
