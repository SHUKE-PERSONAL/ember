import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resendSend = vi.hoisted(() => vi.fn());

vi.mock('resend', () => ({
  Resend: vi.fn(function MockResend() {
    return { emails: { send: resendSend } };
  }),
}));

// Real bcrypt hashes at the lowest cost; verification is not mocked.
vi.mock('./password.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./password.js')>()),
  hashPassword: (plain: string) => bcrypt.hash(plain, 4),
}));

import bcrypt from 'bcryptjs';
import request from 'supertest';
import { prisma } from '../db.js';
import { createApp } from '../index.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const EMAIL = 'ada@example.com';
const PENDING = { status: 'pending' };
const INVALID = { error: 'invalid or expired password reset token' };

let app: ReturnType<typeof createApp>;
let userId: string;

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

// Only Date is faked: Prisma and supertest need real timers.
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T00:00:00Z') });
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('RESEND_API_KEY', 'resend-test-key');
  resendSend.mockReset();
  resendSend.mockResolvedValue({ data: { id: 'email-id' }, error: null });
  app = createApp();
  // Trusting the proxy lets a test choose its client address.
  app.set('trust proxy', 1);
  const user = await prisma.user.create({
    data: {
      handle: 'ada',
      displayName: 'Ada',
      email: EMAIL,
      passwordHash: await bcrypt.hash('old-horse', 4),
    },
  });
  userId = user.id;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function requestReset(email: unknown = EMAIL, address = '192.0.2.1') {
  return request(app).post('/api/auth/request-password-reset')
    .set('X-Forwarded-For', address).send({ email });
}

function reset(token: unknown, newPassword: unknown = 'new-horse') {
  return request(app).post('/api/auth/reset-password').send({ token, newPassword });
}

function login(password: string) {
  return request(app).post('/api/auth/login').send({ identifier: EMAIL, password });
}

function mailedToken(call = 0): string {
  return /\/reset-password\?token=([0-9a-f]+)/.exec(resendSend.mock.calls[call][0].text)![1];
}

async function passwordHash() {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash;
}

describe('POST /api/auth/request-password-reset', () => {
  it('mails a known account one link and stores only its hash', async () => {
    const response = await requestReset();
    expect(response.status).toBe(202);
    expect(response.body).toEqual(PENDING);
    expect(resendSend).toHaveBeenCalledOnce();
    expect(resendSend.mock.calls[0][0]).toMatchObject({
      to: [EMAIL],
      text: expect.stringContaining('expires in 60 minutes'),
    });

    const stored = await prisma.passwordReset.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0].expiresAt).toEqual(new Date('2026-12-25T01:00:00Z'));
    expect(JSON.stringify(stored)).not.toContain(mailedToken());
  });

  it('ignores case and outer spaces and mails the stored address', async () => {
    await prisma.user.update({ where: { id: userId }, data: { email: 'Ada@Example.com' } });
    expect((await requestReset(' ada@example.com ')).body).toEqual(PENDING);
    expect(resendSend).toHaveBeenCalledOnce();
    expect(resendSend.mock.calls[0][0].to).toEqual(['Ada@Example.com']);
    expect((await reset(mailedToken())).body).toMatchObject({ id: userId });
  });

  it('gives an unknown email the same answer and sends nothing', async () => {
    const response = await requestReset('nobody@example.com');
    expect(response.status).toBe(202);
    expect(response.body).toEqual(PENDING);
    expect(resendSend).not.toHaveBeenCalled();
    expect(await prisma.passwordReset.count()).toBe(0);
  });

  it('rejects a missing or blank email', async () => {
    for (const email of [undefined, null, '  ', 7]) {
      const response = await request(app).post('/api/auth/request-password-reset').send({ email });
      expect(response.status).toBe(400);
    }
  });

  it('returns 503 without mail delivery, keeps no token and allows an immediate retry', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('RESEND_API_KEY', '');
    const missing = await requestReset();
    expect(missing.status).toBe(503);
    expect(missing.body).toEqual({ error: 'password reset email unavailable' });
    expect(await prisma.passwordReset.count()).toBe(0);

    vi.stubEnv('RESEND_API_KEY', 'resend-test-key');
    resendSend.mockRejectedValueOnce(new Error('provider request failed'));
    expect((await requestReset()).status).toBe(503);
    expect(await prisma.passwordReset.count()).toBe(0);

    expect((await requestReset()).status).toBe(202);
    expect((await reset(mailedToken(1))).status).toBe(200);
  });

  it('mails nothing when the token cannot be stored and leaves the earlier link working', async () => {
    await requestReset();
    advance(MINUTE);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const upsert = vi.spyOn(prisma.passwordReset, 'upsert').mockRejectedValueOnce(new Error('db down'));
    expect((await requestReset()).status).toBe(500);
    upsert.mockRestore();
    expect(resendSend).toHaveBeenCalledOnce();

    expect((await reset(mailedToken())).status).toBe(200);
    expect((await requestReset()).status).toBe(202);
    expect(resendSend).toHaveBeenCalledTimes(2);
  });

  it('sends one mail per account in 60 seconds and keeps the first link working', async () => {
    await requestReset();
    advance(MINUTE - 1);
    const repeated = await requestReset(EMAIL, '192.0.2.2');
    expect(repeated.status).toBe(202);
    expect(repeated.body).toEqual(PENDING);
    expect(resendSend).toHaveBeenCalledOnce();
    expect((await reset(mailedToken())).status).toBe(200);

    advance(1);
    expect((await requestReset()).status).toBe(202);
    expect(resendSend).toHaveBeenCalledTimes(2);
  });

  it('refuses the 11th request from one address in an hour', async () => {
    expect((await requestReset(' ')).status).toBe(400);
    for (let i = 0; i < 9; i++) {
      expect((await requestReset(`nobody-${i}@example.com`)).status).toBe(202);
    }
    advance(MINUTE);
    const limited = await requestReset();
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({
      error: 'too many password reset requests',
      retryAfterSeconds: 59 * 60,
    });
    expect(resendSend).not.toHaveBeenCalled();
    expect((await requestReset(EMAIL, '192.0.2.2')).status).toBe(202);

    advance(59 * MINUTE);
    expect((await requestReset()).status).toBe(202);
  });
});

describe('POST /api/auth/reset-password', () => {
  it('sets the password once and signs in past earlier failed logins', async () => {
    for (let i = 0; i < 10; i++) await login('wrong-horse');
    expect((await login('old-horse')).status).toBe(429);
    await requestReset();

    const agent = request.agent(app);
    const response = await agent.post('/api/auth/reset-password')
      .send({ token: mailedToken(), newPassword: 'new-horse' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: userId, email: EMAIL, emailVerifiedAt: null });
    expect(response.body.passwordHash).toBeUndefined();
    expect((await agent.get('/api/me')).body.id).toBe(userId);

    const again = await reset(mailedToken(), 'third-horse');
    expect(again.status).toBe(400);
    expect(again.body).toEqual(INVALID);
    expect(again.headers['set-cookie']).toBeUndefined();

    advance(15 * MINUTE);
    expect((await login('old-horse')).status).toBe(401);
    expect((await login('new-horse')).status).toBe(200);
  });

  it('keeps the verification time unchanged', async () => {
    const emailVerifiedAt = new Date('2026-08-22T01:02:03.456Z');
    await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt } });
    await requestReset();

    const response = await reset(mailedToken());
    expect(response.status).toBe(200);
    expect(response.body.emailVerifiedAt).toBe(emailVerifiedAt.toISOString());
  });

  it('lets only one of two parallel uses succeed', async () => {
    await requestReset();
    const passwords = ['horse-one', 'horse-two'];
    const results = await Promise.all(passwords.map((password) => reset(mailedToken(), password)));
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    const winner = passwords[results.findIndex((result) => result.status === 200)];
    expect((await login(winner)).status).toBe(200);
  });

  it('rejects an unknown, replaced or expired token and changes nothing', async () => {
    const before = await passwordHash();
    await requestReset();
    advance(MINUTE);
    await requestReset();

    for (const token of ['unknown', mailedToken(0)]) {
      const response = await reset(token);
      expect(response.status).toBe(400);
      expect(response.body).toEqual(INVALID);
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    advance(60 * MINUTE);
    expect((await reset(mailedToken(1))).body).toEqual(INVALID);
    expect(await passwordHash()).toBe(before);
  });

  it('accepts a token until its last moment and keeps it after a blank password', async () => {
    const before = await passwordHash();
    await requestReset();
    for (const password of [undefined, '', '   ', 7]) {
      const response = await request(app).post('/api/auth/reset-password')
        .send({ token: mailedToken(), newPassword: password });
      expect(response.status).toBe(400);
    }
    expect((await reset('')).status).toBe(400);
    expect(await passwordHash()).toBe(before);

    advance(60 * MINUTE - 1);
    expect((await reset(mailedToken())).status).toBe(200);
  });

  it('stops working once an email change is confirmed', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ identifier: EMAIL, password: 'old-horse' });
    await requestReset();
    await agent.post('/api/auth/change-email')
      .send({ currentPassword: 'old-horse', newEmail: 'new@example.com' });
    const confirmation = /token=([0-9a-f]+)/.exec(resendSend.mock.calls[1][0].text)![1];
    expect((await agent.post('/api/auth/confirm-email-change').send({ token: confirmation })).status)
      .toBe(200);

    expect((await reset(mailedToken())).body).toEqual(INVALID);
  });
});
