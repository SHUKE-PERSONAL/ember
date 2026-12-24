import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resendSend = vi.hoisted(() => vi.fn());

vi.mock('resend', () => ({
  Resend: vi.fn(function MockResend() {
    return { emails: { send: resendSend } };
  }),
}));

import request from 'supertest';
import { prisma } from '../db.js';
import { createApp } from '../index.js';
import { hashPassword } from './password.js';
import { hashVerificationToken } from './verification.js';

// A fresh app per test starts with empty registration and login limits.
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  app = createApp();
});

// Moves the clock past the wait between two email changes. Only Date is faked:
// Prisma and supertest need real timers.
function passEmailChangeWait() {
  const later = Date.now() + 60 * 1000;
  vi.useFakeTimers({ toFake: ['Date'], now: later });
}

afterEach(() => {
  vi.useRealTimers();
  resendSend.mockReset();
  vi.restoreAllMocks();
});

async function registerAndGetToken(agent: ReturnType<typeof request.agent>, data: Record<string, string>) {
  const previousApiKey = process.env.RESEND_API_KEY;
  const previousNodeEnv = process.env.NODE_ENV;
  delete process.env.RESEND_API_KEY;
  process.env.NODE_ENV = 'test';
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const registration = await agent.post('/api/auth/register').send(data);
    if (registration.body.emailDelivery !== 'logged') {
      throw new Error('registration did not report logged delivery');
    }
    const activationLog = log.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes('/activate?token='));
    if (!activationLog) throw new Error('activation link was not logged');
    const link = activationLog.slice(activationLog.indexOf('http'));
    const token = new URL(link).searchParams.get('token');
    if (!token) throw new Error('activation token was not logged');
    return { registration, token };
  } finally {
    log.mockRestore();
    if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousApiKey;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
}

async function requestEmailChangeAndGetToken(
  agent: ReturnType<typeof request.agent>,
  data: Record<string, string>,
) {
  const previousApiKey = process.env.RESEND_API_KEY;
  const previousNodeEnv = process.env.NODE_ENV;
  delete process.env.RESEND_API_KEY;
  process.env.NODE_ENV = 'test';
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const response = await agent.post('/api/auth/change-email').send(data);
    const emailLog = log.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes('/confirm-email-change?token='));
    if (!emailLog) throw new Error('email-change link was not logged');
    const link = emailLog.slice(emailLog.indexOf('http'));
    const token = new URL(link).searchParams.get('token');
    if (!token) throw new Error('email-change token was not logged');
    return { response, token };
  } finally {
    log.mockRestore();
    if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousApiKey;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
}

describe('GET /api/me', () => {
  it('keeps session authentication and accepts a valid Bearer API key', async () => {
    const agent = request.agent(app);
    const registration = await agent.post('/api/auth/register').send({
      handle: 'me-bearer-user',
      email: 'me-bearer-user@example.com',
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);

    const sessionResponse = await agent.get('/api/me');
    expect(sessionResponse.status).toBe(200);
    expect(sessionResponse.body).toMatchObject({ id: registration.body.id, handle: 'me-bearer-user' });

    const created = await agent.post('/api/apikeys').send({ name: 'me verification' });
    expect(created.status).toBe(201);

    const bearerResponse = await request(app)
      .get('/api/me')
      .set('Authorization', `Bearer ${created.body.key}`);
    expect(bearerResponse.status).toBe(200);
    expect(bearerResponse.body).toMatchObject({
      id: registration.body.id,
      handle: 'me-bearer-user',
      email: 'me-bearer-user@example.com',
    });
    expect(bearerResponse.body.password).toBeUndefined();
    expect(bearerResponse.body.passwordHash).toBeUndefined();
  });

  it('rejects invalid and expired Bearer API keys', async () => {
    const agent = request.agent(app);
    const registration = await agent.post('/api/auth/register').send({
      handle: 'me-expiry-user',
      email: 'me-expiry-user@example.com',
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);

    const created = await agent.post('/api/apikeys').send({ name: 'expiring me key' });
    expect(created.status).toBe(201);

    const invalid = await request(app)
      .get('/api/me')
      .set('Authorization', 'Bearer not-a-real-key');
    expect(invalid.status).toBe(401);
    expect(invalid.body).toEqual({ error: 'invalid API key' });

    await prisma.apiKey.update({
      where: { id: created.body.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await request(app)
      .get('/api/me')
      .set('Authorization', `Bearer ${created.body.key}`);
    expect(expired.status).toBe(401);
    expect(expired.body).toEqual({ error: 'invalid API key' });
  });
});

describe('PATCH /api/me', () => {
  const family = '👨‍👩‍👧‍👦';

  async function registerEditor() {
    const agent = request.agent(app);
    const registration = await agent.post('/api/auth/register').send({
      handle: 'editor',
      displayName: 'Old Name',
      bio: 'Old bio',
      email: 'editor@example.com',
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);
    return { agent, id: registration.body.id as string };
  }

  it('needs a session, even with a valid API key', async () => {
    const { agent, id } = await registerEditor();
    const created = await agent.post('/api/apikeys').send({ name: 'profile key' });
    expect(created.status).toBe(201);

    const anonymous = await request(app).patch('/api/me').send({ displayName: 'New Name' });
    const withKey = await request(app)
      .patch('/api/me')
      .set('Authorization', `Bearer ${created.body.key}`)
      .send({ displayName: 'New Name' });

    for (const response of [anonymous, withKey]) {
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'not authenticated' });
    }
    expect(await prisma.user.findUniqueOrThrow({ where: { id } }))
      .toMatchObject({ displayName: 'Old Name', bio: 'Old bio' });
  });

  it('returns 401 when the account of the session no longer exists', async () => {
    const { agent, id } = await registerEditor();
    await prisma.emailVerification.deleteMany({ where: { userId: id } });
    await prisma.user.delete({ where: { id } });

    const response = await agent.patch('/api/me').send({ displayName: 'New Name' });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'not authenticated' });
  });

  it('updates only the caller and shows the new values on the profile and existing posts', async () => {
    const { agent, id } = await registerEditor();
    const other = await prisma.user.create({
      data: {
        handle: 'bystander',
        displayName: 'Bystander',
        bio: 'Unrelated',
        email: 'bystander@example.com',
        passwordHash: 'unused',
      },
    });
    const post = await prisma.post.create({ data: { text: 'written before', authorId: id } });

    const response = await agent.patch('/api/me').send({ displayName: ' New Name ', bio: '\nNew bio ' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id, displayName: 'New Name', bio: 'New bio' });
    expect(response.body).toEqual((await agent.get('/api/me')).body);
    expect(response.body).not.toHaveProperty('passwordHash');

    const profile = await request(app).get('/api/users/editor');
    expect(profile.body).toMatchObject({ displayName: 'New Name', bio: 'New bio' });
    const detail = await request(app).get(`/api/posts/${post.id}`);
    expect(detail.body.post.author).toEqual({ id, handle: 'editor', displayName: 'New Name' });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
  });

  it.each([
    [{ displayName: 'New Name' }, { displayName: 'New Name', bio: 'Old bio' }],
    [{ bio: 'New bio' }, { displayName: 'Old Name', bio: 'New bio' }],
    [{}, { displayName: 'Old Name', bio: 'Old bio' }],
    [{ displayName: '  ' }, { displayName: 'editor', bio: 'Old bio' }],
    [{ bio: ' \n ' }, { displayName: 'Old Name', bio: null }],
    [{ bio: null }, { displayName: 'Old Name', bio: null }],
    // The limits count what a reader sees as one character, after trimming.
    [
      { displayName: ` ${family.repeat(50)} `, bio: ` ${family.repeat(160)} ` },
      { displayName: family.repeat(50), bio: family.repeat(160) },
    ],
  ])('stores %j as %j', async (body, stored) => {
    const { agent, id } = await registerEditor();

    const response = await agent.patch('/api/me').send(body);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject(stored);
    expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject(stored);
  });

  it.each([
    [{ displayName: 'n'.repeat(51), bio: 'New bio' }, 'displayName must be at most 50 characters'],
    [{ displayName: 'New Name', bio: 'b'.repeat(161) }, 'bio must be at most 160 characters'],
    [{ displayName: 7, bio: 'New bio' }, 'displayName must be a string'],
    [{ displayName: null }, 'displayName must be a string'],
    [{ displayName: 'New Name', bio: 7 }, 'bio must be a string or null'],
    [{ bio: ['New bio'] }, 'bio must be a string or null'],
  ])('rejects %j without changing anything', async (body, error) => {
    const { agent, id } = await registerEditor();

    const response = await agent.patch('/api/me').send(body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error });
    expect(await prisma.user.findUniqueOrThrow({ where: { id } }))
      .toMatchObject({ displayName: 'Old Name', bio: 'Old bio' });
  });
});

describe('POST /api/auth/login', () => {
  it('authenticates with either the registered email or handle', async () => {
    const registration = await request(app).post('/api/auth/register').send({
      handle: 'login-user',
      email: 'login-user@example.com',
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);

    const byEmail = await request(app).post('/api/auth/login').send({
      identifier: 'login-user@example.com',
      password: 'correct-horse',
    });
    expect(byEmail.status).toBe(200);
    expect(byEmail.body).toMatchObject({ handle: 'login-user', email: 'login-user@example.com' });
    expect(byEmail.body.passwordHash).toBeUndefined();

    const byHandle = await request(app).post('/api/auth/login').send({
      identifier: 'login-user',
      password: 'correct-horse',
    });
    expect(byHandle.status).toBe(200);
    expect(byHandle.body).toMatchObject({ handle: 'login-user', email: 'login-user@example.com' });
    expect(byHandle.body.passwordHash).toBeUndefined();
  });

  it('logs in the owner of an email that another account has as its handle', async () => {
    const email = 'victim@example.com';
    const agent = request.agent(app);
    const victim = await agent.post('/api/auth/register').send({
      handle: 'victim',
      email,
      password: 'victim-password',
    });
    expect(victim.status).toBe(201);
    // Registration rejects this handle, so insert it the way an older account has it.
    await prisma.user.create({
      data: {
        handle: email,
        displayName: 'Squatter',
        email: 'squatter@example.com',
        passwordHash: await hashPassword('squatter-password'),
      },
    });

    const before = await request(app).post('/api/auth/login').send({
      identifier: email,
      password: 'victim-password',
    });
    expect(before.status).toBe(200);
    expect(before.body.id).toBe(victim.body.id);

    const change = await agent.post('/api/auth/change-password').send({
      currentPassword: 'victim-password',
      newPassword: 'new-victim-password',
    });
    expect(change.status).toBe(204);

    const after = await request(app).post('/api/auth/login').send({
      identifier: email,
      password: 'new-victim-password',
    });
    expect(after.status).toBe(200);
    expect(after.body.id).toBe(victim.body.id);
  });

  it.each(['ada', 'ADA', ' Ada ', 'ada@example.com', ' ADA@EXAMPLE.COM '])(
    'finds Ada by %j and shows the handle and email as registered',
    async (identifier) => {
      await request(app).post('/api/auth/register')
        .send({ handle: 'Ada', email: 'Ada@Example.com', password: 'correct-horse' });

      const response = await request(app).post('/api/auth/login')
        .send({ identifier, password: 'correct-horse' });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ handle: 'Ada', email: 'Ada@Example.com' });
      expect(response.body.passwordHash).toBeUndefined();
      expect(response.body.sessionVersion).toBeUndefined();
    },
  );

  it('keeps older accounts whose handles differ only in case or outer spaces apart', async () => {
    for (const [handle, email] of [
      ['Bo', 'first@example.com'],
      ['bo', 'second@example.com'],
      ['Cy ', 'third@example.com'],
      // An email match comes before this handle, whatever the capitals.
      ['FIRST@example.com', 'fourth@example.com'],
    ]) {
      await prisma.user.create({
        data: { handle, displayName: handle, email, passwordHash: await hashPassword(email) },
      });
    }
    const login = (identifier: string, password: string) =>
      request(app).post('/api/auth/login').send({ identifier, password });

    expect((await login('Bo', 'first@example.com')).body.handle).toBe('Bo');
    expect((await login('bo', 'second@example.com')).body.handle).toBe('bo');
    expect((await login('Bo', 'second@example.com')).status).toBe(401);
    for (const password of ['first@example.com', 'second@example.com']) {
      expect((await login('BO', password)).status).toBe(401);
    }
    expect((await login('Cy ', 'third@example.com')).body.handle).toBe('Cy ');
    expect((await login('FIRST@example.com', 'first@example.com')).body.handle).toBe('Bo');
    expect((await login('FIRST@example.com', 'fourth@example.com')).status).toBe(401);
  });

  it('returns invalid credentials for an unknown identifier', async () => {
    const response = await request(app).post('/api/auth/login').send({
      identifier: 'does-not-exist',
      password: 'correct-horse',
    });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid credentials' });
  });
});

describe('POST /api/auth/register', () => {
  it('still requires separate handle and email fields', async () => {
    const missingHandle = await request(app).post('/api/auth/register').send({
      email: 'missing-handle@example.com',
      password: 'correct-horse',
    });
    expect(missingHandle.status).toBe(400);

    const missingEmail = await request(app).post('/api/auth/register').send({
      handle: 'missing-email',
      password: 'correct-horse',
    });
    expect(missingEmail.status).toBe(400);
  });

  it.each([
    'victim@example.com',
    'a b',
    'x/y',
    'j.doe',
    'a'.repeat(31),
  ])('rejects the handle %j without creating a user', async (handle) => {
    const response = await request(app).post('/api/auth/register').send({
      handle,
      email: 'rejected-handle@example.com',
      password: 'correct-horse',
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'handle must be 1-30 characters: letters, numbers, "_" or "-"',
    });
    expect(await prisma.user.count()).toBe(0);
  });

  it.each([
    ['ada', 'ada'],
    ['a_b-1', 'a_b-1'],
    ['舒克', '舒克'],
    ['a'.repeat(30), 'a'.repeat(30)],
    // Astral-plane letters are one character each, not two UTF-16 units.
    ['𠮷'.repeat(30), '𠮷'.repeat(30)],
    [' ada ', 'ada'],
  ])('registers the handle %j as %j', async (handle, stored) => {
    const response = await request(app).post('/api/auth/register').send({
      handle,
      email: 'accepted-handle@example.com',
      password: 'correct-horse',
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ handle: stored, displayName: stored });
    expect(await prisma.user.count({ where: { handle: stored } })).toBe(1);
  });

  it.each([
    [{ displayName: 'n'.repeat(51) }, 'displayName must be at most 50 characters'],
    [{ bio: 'b'.repeat(161) }, 'bio must be at most 160 characters'],
  ])('rejects the over-length %j without creating a user', async (fields, error) => {
    const response = await request(app).post('/api/auth/register').send({
      handle: 'too-long',
      email: 'too-long@example.com',
      password: 'correct-horse',
      ...fields,
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error });
    expect(await prisma.user.count()).toBe(0);
  });

  it.each([
    ['ada', 'other@example.com'],
    ['other', 'ada@example.com'],
    ['other', ' ADA@example.com '],
  ])('rejects %j with %j when Ada / Ada@Example.com exists', async (handle, email) => {
    const register = (body: object) =>
      request(app).post('/api/auth/register').send({ password: 'correct-horse', ...body });
    expect((await register({ handle: 'Ada', email: 'Ada@Example.com' })).status).toBe(201);

    const response = await register({ handle, email });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'handle or email already in use' });
    expect(await prisma.user.count()).toBe(1);
  });

  it('does not treat "_" in a handle as a wildcard', async () => {
    const register = (handle: string) => request(app).post('/api/auth/register')
      .send({ handle, email: `${handle}@example.com`, password: 'correct-horse' });
    expect((await register('a_b')).status).toBe(201);
    expect((await register('axb')).status).toBe(201);

    const found = await request(app).get('/api/users/A_B');
    expect(found.status).toBe(200);
    expect(found.body.handle).toBe('a_b');
  });

  it('trims the email and keeps its capitals', async () => {
    const response = await request(app).post('/api/auth/register')
      .send({ handle: 'ada', email: ' Ada@Example.com ', password: 'correct-horse' });
    expect(response.status).toBe(201);
    expect(response.body.email).toBe('Ada@Example.com');
  });

  it('trims the display name and bio before counting and storing them', async () => {
    const response = await request(app).post('/api/auth/register').send({
      handle: 'padded',
      displayName: ` ${'n'.repeat(50)} `,
      bio: ` ${'b'.repeat(160)} `,
      email: 'padded@example.com',
      password: 'correct-horse',
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ displayName: 'n'.repeat(50), bio: 'b'.repeat(160) });
  });

  it('rejects an email without an @ so it cannot shadow a handle at login', async () => {
    const response = await request(app).post('/api/auth/register').send({
      handle: 'email-squatter',
      email: 'ada',
      password: 'correct-horse',
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'email must contain "@"' });
    expect(await prisma.user.count()).toBe(0);
  });

  it('fails closed for missing or blank production mail keys while keeping the token', async () => {
    const previousApiKey = process.env.RESEND_API_KEY;
    const previousNodeEnv = process.env.NODE_ENV;
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    process.env.NODE_ENV = 'production';

    try {
      for (const [suffix, apiKey] of [['missing', undefined], ['blank', '   ']] as const) {
        if (apiKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = apiKey;
        const email = `production-${suffix}@example.com`;
        const response = await request(app).post('/api/auth/register').send({
          handle: `production-${suffix}`,
          email,
          password: 'correct-horse',
        });

        expect(response.status).toBe(503);
        expect(response.body).toEqual({ error: 'activation email unavailable' });
        expect(response.text).not.toContain('/activate?token=');
        const user = await prisma.user.findUniqueOrThrow({
          where: { email },
          select: { id: true },
        });
        expect(await prisma.emailVerification.count({ where: { userId: user.id } })).toBe(1);
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('returns sent delivery for an accepted Resend request', async () => {
    const previousApiKey = process.env.RESEND_API_KEY;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.RESEND_API_KEY = 'resend-test-key';
    process.env.NODE_ENV = 'test';
    resendSend.mockResolvedValueOnce({ data: { id: 'email-id' }, error: null });

    try {
      const response = await request(app).post('/api/auth/register').send({
        handle: 'provider-success-user',
        email: 'provider-success-user@example.com',
        password: 'correct-horse',
      });

      expect(response.status).toBe(201);
      expect(response.body.emailDelivery).toBe('sent');
      expect(response.body).not.toHaveProperty('token');
    } finally {
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('signs the user in when the provider rejects registration mail, so they can resend it', async () => {
    const previousApiKey = process.env.RESEND_API_KEY;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.RESEND_API_KEY = 'resend-test-key';
    process.env.NODE_ENV = 'test';
    resendSend.mockRejectedValueOnce(new Error('provider request failed'));

    const agent = request.agent(app);
    try {
      const response = await agent.post('/api/auth/register').send({
        handle: 'provider-failure-user',
        email: 'provider-failure-user@example.com',
        password: 'correct-horse',
      });

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'activation email unavailable' });
      expect(response.text).not.toContain('/activate?token=');
      const user = await prisma.user.findUniqueOrThrow({
        where: { email: 'provider-failure-user@example.com' },
        select: { id: true },
      });
      expect(await prisma.emailVerification.count({ where: { userId: user.id } })).toBe(1);

      const me = await agent.get('/api/me');
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({
        id: user.id,
        handle: 'provider-failure-user',
        emailVerifiedAt: null,
      });

      resendSend.mockResolvedValueOnce({ data: { id: 'resent-email-id' }, error: null });
      const resent = await agent.post('/api/auth/resend-activation');
      expect(resent.status).toBe(200);
      expect(resent.body.emailDelivery).toBe('sent');
    } finally {
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });
});

describe('POST /api/auth/change-password', () => {
  it('requires an authenticated session', async () => {
    const response = await request(app).post('/api/auth/change-password').send({
      currentPassword: 'correct-horse',
      newPassword: 'new-correct-horse',
    });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'not authenticated' });
  });

  it('rejects missing or blank values without changing the stored hash', async () => {
    const agent = request.agent(app);
    const registration = await agent.post('/api/auth/register').send({
      handle: 'change-invalid-user',
      email: 'change-invalid-user@example.com',
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);

    const before = await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { passwordHash: true },
    });
    const invalidBodies = [
      { newPassword: 'new-correct-horse' },
      { currentPassword: 'correct-horse' },
      { currentPassword: ' ', newPassword: 'new-correct-horse' },
      { currentPassword: 'correct-horse', newPassword: ' ' },
    ];

    for (const body of invalidBodies) {
      const response = await agent.post('/api/auth/change-password').send(body);
      expect(response.status).toBe(400);
    }

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { passwordHash: true },
    });
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('rejects a wrong current password without changing the stored hash', async () => {
    const agent = request.agent(app);
    const registration = await agent.post('/api/auth/register').send({
      handle: 'change-wrong-user',
      email: 'change-wrong-user@example.com',
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);

    const before = await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { passwordHash: true },
    });
    const response = await agent.post('/api/auth/change-password').send({
      currentPassword: 'wrong-horse',
      newPassword: 'new-correct-horse',
    });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid current password' });
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { passwordHash: true },
    });
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('changes only the authenticated user password and keeps the session usable', async () => {
    const agent = request.agent(app);
    const otherAgent = request.agent(app);
    const registration = await agent.post('/api/auth/register').send({
      handle: 'change-success-user',
      email: 'change-success-user@example.com',
      password: 'correct-horse',
    });
    const otherRegistration = await otherAgent.post('/api/auth/register').send({
      handle: 'change-other-user',
      email: 'change-other-user@example.com',
      password: 'other-correct-horse',
    });
    expect(registration.status).toBe(201);
    expect(otherRegistration.status).toBe(201);

    const before = await prisma.user.findMany({
      where: { id: { in: [registration.body.id, otherRegistration.body.id] } },
      select: { id: true, passwordHash: true },
    });
    const beforeById = new Map(before.map((user) => [user.id, user.passwordHash]));

    const response = await agent.post('/api/auth/change-password').send({
      currentPassword: 'correct-horse',
      newPassword: 'new-correct-horse',
    });
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
    expect(response.body.passwordHash).toBeUndefined();

    const me = await agent.get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ handle: 'change-success-user' });
    expect(me.body.password).toBeUndefined();
    expect(me.body.passwordHash).toBeUndefined();

    const after = await prisma.user.findMany({
      where: { id: { in: [registration.body.id, otherRegistration.body.id] } },
      select: { id: true, passwordHash: true },
    });
    const afterById = new Map(after.map((user) => [user.id, user.passwordHash]));
    expect(afterById.get(registration.body.id)).not.toBe(beforeById.get(registration.body.id));
    expect(afterById.get(otherRegistration.body.id)).toBe(beforeById.get(otherRegistration.body.id));

    const oldLogin = await request(app).post('/api/auth/login').send({
      identifier: 'change-success-user',
      password: 'correct-horse',
    });
    expect(oldLogin.status).toBe(401);
    expect(oldLogin.body.passwordHash).toBeUndefined();

    const newLogin = await request(app).post('/api/auth/login').send({
      identifier: 'change-success-user',
      password: 'new-correct-horse',
    });
    expect(newLogin.status).toBe(200);
    expect(newLogin.body.password).toBeUndefined();
    expect(newLogin.body.passwordHash).toBeUndefined();
  });
});

describe('email activation', () => {
  it('activates a valid token, exposes verification state, and rejects reuse', async () => {
    const agent = request.agent(app);
    const { registration, token } = await registerAndGetToken(agent, {
      handle: 'activation-user',
      email: 'activation-user@example.com',
      password: 'correct-horse',
    });

    expect(registration.status).toBe(201);
    expect(registration.body.emailVerifiedAt).toBeNull();

    const activation = await agent.post('/api/auth/activate').send({ token });
    expect(activation.status).toBe(200);
    expect(activation.body).toMatchObject({
      handle: 'activation-user',
      emailVerifiedAt: expect.any(String),
    });

    const me = await agent.get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body.emailVerifiedAt).toBe(activation.body.emailVerifiedAt);

    const reused = await agent.post('/api/auth/activate').send({ token });
    expect(reused.status).toBe(400);
    expect(reused.body).toEqual({ error: 'invalid or expired activation token' });

    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const resend = await agent.post('/api/auth/resend-activation');
      expect(resend.status).toBe(200);
      expect(resend.body).toMatchObject({
        handle: 'activation-user',
        emailVerifiedAt: activation.body.emailVerifiedAt,
        emailDelivery: 'not-needed',
      });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('rejects invalid and expired tokens with a clear error', async () => {
    const agent = request.agent(app);
    const { registration, token } = await registerAndGetToken(agent, {
      handle: 'expired-user',
      email: 'expired-user@example.com',
      password: 'correct-horse',
    });
    await prisma.emailVerification.update({
      where: { tokenHash: hashVerificationToken(token) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const invalid = await agent.post('/api/auth/activate').send({ token: 'not-a-token' });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ error: 'invalid or expired activation token' });

    const expired = await agent.post('/api/auth/activate').send({ token });
    expect(expired.status).toBe(400);
    expect(expired.body).toEqual({ error: 'invalid or expired activation token' });
    expect(await prisma.emailVerification.count({ where: { userId: registration.body.id } })).toBe(0);
  });

  it('resend invalidates the previous token', async () => {
    const agent = request.agent(app);
    const { token: firstToken } = await registerAndGetToken(agent, {
      handle: 'resend-user',
      email: 'resend-user@example.com',
      password: 'correct-horse',
    });

    const previousApiKey = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const resend = await agent.post('/api/auth/resend-activation');
      expect(resend.status).toBe(200);
      expect(resend.body.emailDelivery).toBe('logged');
      const throttled = await agent.post('/api/auth/resend-activation');
      expect(throttled.status).toBe(429);
      expect(throttled.body).toMatchObject({
        error: 'activation resend throttled',
        retryAfterSeconds: expect.any(Number),
      });
      const activationLog = log.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes('/activate?token='));
      expect(activationLog).toBeDefined();
      const secondToken = new URL(activationLog!.slice(activationLog!.indexOf('http')))
        .searchParams.get('token');
      expect(secondToken).toEqual(expect.any(String));

      const first = await agent.post('/api/auth/activate').send({ token: firstToken });
      expect(first.status).toBe(400);
      const second = await agent.post('/api/auth/activate').send({ token: secondToken });
      expect(second.status).toBe(200);
      expect(second.body.emailVerifiedAt).toEqual(expect.any(String));
    } finally {
      log.mockRestore();
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
    }
  });

  it('returns 503 for unavailable resend mail, keeps the token, and allows an immediate retry', async () => {
    const agent = request.agent(app);
    const { registration } = await registerAndGetToken(agent, {
      handle: 'resend-failure-user',
      email: 'resend-failure-user@example.com',
      password: 'correct-horse',
    });
    const previousApiKey = process.env.RESEND_API_KEY;
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.RESEND_API_KEY;
    process.env.NODE_ENV = 'production';

    try {
      const failed = await agent.post('/api/auth/resend-activation');
      expect(failed.status).toBe(503);
      expect(failed.body).toEqual({ error: 'activation email unavailable' });
      expect(failed.text).not.toContain('/activate?token=');
      expect(await prisma.emailVerification.count({ where: { userId: registration.body.id } }))
        .toBe(1);

      process.env.RESEND_API_KEY = 'resend-test-key';
      process.env.NODE_ENV = 'test';
      resendSend.mockRejectedValueOnce(new Error('provider request failed'));
      const rejected = await agent.post('/api/auth/resend-activation');
      expect(rejected.status).toBe(503);
      expect(rejected.body).toEqual({ error: 'activation email unavailable' });
      expect(rejected.text).not.toContain('/activate?token=');
      expect(await prisma.emailVerification.count({ where: { userId: registration.body.id } }))
        .toBe(1);

      resendSend.mockResolvedValueOnce({ data: { id: 'retry-email-id' }, error: null });
      const retried = await agent.post('/api/auth/resend-activation');
      expect(retried.status).toBe(200);
      expect(retried.body).not.toHaveProperty('token');
      expect(retried.body.emailDelivery).toBe('sent');
      expect(await prisma.emailVerification.count({ where: { userId: registration.body.id } }))
        .toBe(1);
    } finally {
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });
});

describe('email change', () => {
  it('requires authentication, validates the password and address, and preserves the account', async () => {
    const unauthenticated = await request(app).post('/api/auth/change-email').send({
      currentPassword: 'correct-horse',
      newEmail: 'new@example.com',
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body).toEqual({ error: 'not authenticated' });

    const agent = request.agent(app);
    const { registration } = await registerAndGetToken(agent, {
      handle: 'email-change-validation-user',
      email: 'email-change-validation@example.com',
      password: 'correct-horse',
    });
    const otherAgent = request.agent(app);
    await registerAndGetToken(otherAgent, {
      handle: 'email-change-owned-user',
      email: 'email-change-owned@example.com',
      password: 'correct-horse',
    });

    const invalidBodies = [
      { newEmail: 'new@example.com' },
      { currentPassword: 'correct-horse' },
      { currentPassword: ' ', newEmail: 'new@example.com' },
      { currentPassword: 'correct-horse', newEmail: ' ' },
    ];
    for (const body of invalidBodies) {
      const response = await agent.post('/api/auth/change-email').send(body);
      expect(response.status).toBe(400);
    }

    const wrongPassword = await agent.post('/api/auth/change-email').send({
      currentPassword: 'wrong-horse',
      newEmail: 'new@example.com',
    });
    expect(wrongPassword.status).toBe(401);

    const sameEmail = await agent.post('/api/auth/change-email').send({
      currentPassword: 'correct-horse',
      newEmail: 'email-change-validation@example.com',
    });
    expect(sameEmail.status).toBe(400);

    const notAnEmail = await agent.post('/api/auth/change-email').send({
      currentPassword: 'correct-horse',
      newEmail: 'ada',
    });
    expect(notAnEmail.status).toBe(400);
    expect(notAnEmail.body).toEqual({ error: 'newEmail must contain "@"' });

    const ownedEmail = await agent.post('/api/auth/change-email').send({
      currentPassword: 'correct-horse',
      newEmail: 'email-change-owned@example.com',
    });
    expect(ownedEmail.status).toBe(409);

    const unchanged = await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { email: true, emailVerifiedAt: true },
    });
    expect(unchanged).toEqual({
      email: 'email-change-validation@example.com',
      emailVerifiedAt: null,
    });
    expect(await prisma.pendingEmailChange.count()).toBe(0);
  });

  it('ignores case when comparing the new address with existing ones', async () => {
    const agent = request.agent(app);
    const { registration } = await registerAndGetToken(agent, {
      handle: 'grace',
      email: 'grace@example.com',
      password: 'correct-horse',
    });
    const { token } = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: ' ADA@example.com ',
    });
    // The address is taken between the request and the confirmation.
    await registerAndGetToken(request.agent(app), {
      handle: 'ada',
      email: 'Ada@Example.com',
      password: 'correct-horse',
    });
    const confirmed = await agent.post('/api/auth/confirm-email-change').send({ token });
    expect(confirmed.status).toBe(409);
    expect(confirmed.body).toEqual({ error: 'email already in use' });

    const change = (newEmail: string) => agent.post('/api/auth/change-email')
      .send({ currentPassword: 'correct-horse', newEmail });
    expect((await change('ADA@example.com')).status).toBe(409);
    const own = await change('Grace@Example.com');
    expect(own.status).toBe(400);
    expect(own.body).toEqual({ error: 'new email must be different' });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: registration.body.id } }))
      .toMatchObject({ email: 'grace@example.com' });
  });

  it('replaces one hashed pending token, confirms atomically, and keeps the session', async () => {
    const agent = request.agent(app);
    const { registration, token: activationToken } = await registerAndGetToken(agent, {
      handle: 'email-change-success-user',
      email: 'email-change-old@example.com',
      password: 'correct-horse',
    });
    const activation = await agent.post('/api/auth/activate').send({ token: activationToken });
    expect(activation.status).toBe(200);
    const verifiedAt = activation.body.emailVerifiedAt;

    const first = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: 'email-change-first@example.com',
    });
    expect(first.response.status).toBe(202);
    expect(first.response.body).toEqual({ status: 'pending' });
    const firstPending = await prisma.pendingEmailChange.findUniqueOrThrow({
      where: { userId: registration.body.id },
    });
    expect(firstPending.pendingEmail).toBe('email-change-first@example.com');
    expect(firstPending.tokenHash).toBe(hashVerificationToken(first.token));
    expect(firstPending.tokenHash).not.toBe(first.token);

    const beforeConfirmation = await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { email: true, emailVerifiedAt: true },
    });
    expect(beforeConfirmation).toEqual({
      email: 'email-change-old@example.com',
      emailVerifiedAt: new Date(verifiedAt),
    });

    passEmailChangeWait();
    const second = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: 'email-change-final@example.com',
    });
    expect(second.response.status).toBe(202);
    expect(await prisma.pendingEmailChange.count({ where: { userId: registration.body.id } }))
      .toBe(1);

    const replaced = await agent.post('/api/auth/confirm-email-change').send({ token: first.token });
    expect(replaced.status).toBe(400);
    expect(replaced.body).toEqual({ error: 'invalid or expired email change token' });

    const confirmed = await request(app).post('/api/auth/confirm-email-change')
      .send({ token: second.token });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({
      id: registration.body.id,
      email: 'email-change-final@example.com',
      emailVerifiedAt: expect.any(String),
    });
    expect(confirmed.body.passwordHash).toBeUndefined();
    expect(confirmed.body.token).toBeUndefined();
    expect(new Date(confirmed.body.emailVerifiedAt).getTime()).toBeGreaterThan(
      new Date(verifiedAt).getTime(),
    );
    expect(await prisma.pendingEmailChange.count({ where: { userId: registration.body.id } }))
      .toBe(0);

    const me = await agent.get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      id: registration.body.id,
      email: 'email-change-final@example.com',
    });

    const oldLogin = await request(app).post('/api/auth/login').send({
      identifier: 'email-change-old@example.com',
      password: 'correct-horse',
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(app).post('/api/auth/login').send({
      identifier: 'email-change-final@example.com',
      password: 'correct-horse',
    });
    expect(newLogin.status).toBe(200);
    expect(newLogin.body.passwordHash).toBeUndefined();

    passEmailChangeWait();
    const raceRequest = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: 'email-change-race@example.com',
    });
    const raceResults = await Promise.all([
      agent.post('/api/auth/confirm-email-change').send({ token: raceRequest.token }),
      agent.post('/api/auth/confirm-email-change').send({ token: raceRequest.token }),
    ]);
    expect(raceResults.map((result) => result.status).sort()).toEqual([200, 400]);
    expect(await prisma.pendingEmailChange.count({ where: { userId: registration.body.id } }))
      .toBe(0);
  });

  it('removes only its pending record when delivery is unavailable', async () => {
    const agent = request.agent(app);
    const { registration } = await registerAndGetToken(agent, {
      handle: 'email-change-mail-failure-user',
      email: 'email-change-mail-failure-old@example.com',
      password: 'correct-horse',
    });
    const previousApiKey = process.env.RESEND_API_KEY;
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.RESEND_API_KEY;
    process.env.NODE_ENV = 'production';

    try {
      const response = await agent.post('/api/auth/change-email').send({
        currentPassword: 'correct-horse',
        newEmail: 'email-change-mail-failure-new@example.com',
      });
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'activation email unavailable' });
      expect(response.text).not.toContain('/confirm-email-change?token=');
      expect(await prisma.pendingEmailChange.count({ where: { userId: registration.body.id } }))
        .toBe(0);
      await expect(prisma.user.findUniqueOrThrow({
        where: { id: registration.body.id },
        select: { email: true, emailVerifiedAt: true },
      })).resolves.toEqual({ email: 'email-change-mail-failure-old@example.com', emailVerifiedAt: null });
    } finally {
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('rejects provider failures without leaving a pending token', async () => {
    const agent = request.agent(app);
    const { registration } = await registerAndGetToken(agent, {
      handle: 'change-provider-failure-user',
      email: 'email-change-provider-failure-old@example.com',
      password: 'correct-horse',
    });
    const previousApiKey = process.env.RESEND_API_KEY;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.RESEND_API_KEY = 'resend-test-key';
    process.env.NODE_ENV = 'test';
    resendSend.mockRejectedValueOnce(new Error('provider request failed'));

    try {
      const response = await agent.post('/api/auth/change-email').send({
        currentPassword: 'correct-horse',
        newEmail: 'email-change-provider-failure-new@example.com',
      });
      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'activation email unavailable' });
      expect(await prisma.pendingEmailChange.count({ where: { userId: registration.body.id } }))
        .toBe(0);
      const unchanged = await prisma.user.findUniqueOrThrow({
        where: { id: registration.body.id },
        select: { email: true },
      });
      expect(unchanged.email).toBe('email-change-provider-failure-old@example.com');
    } finally {
      if (previousApiKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = previousApiKey;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('rejects invalid, expired, reused, and conflicting confirmation tokens', async () => {
    const agent = request.agent(app);
    const { registration } = await registerAndGetToken(agent, {
      handle: 'email-change-token-user',
      email: 'email-change-token-old@example.com',
      password: 'correct-horse',
    });

    const invalid = await agent.post('/api/auth/confirm-email-change').send({ token: 'not-a-token' });
    expect(invalid.status).toBe(400);

    const expiredRequest = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: 'email-change-expired@example.com',
    });
    await prisma.pendingEmailChange.update({
      where: { tokenHash: hashVerificationToken(expiredRequest.token) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await agent.post('/api/auth/confirm-email-change')
      .send({ token: expiredRequest.token });
    expect(expired.status).toBe(400);
    expect(expired.body).toEqual({ error: 'invalid or expired email change token' });
    expect(await prisma.pendingEmailChange.count({ where: { userId: registration.body.id } }))
      .toBe(0);

    passEmailChangeWait();
    const conflictingRequest = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: 'email-change-conflict@example.com',
    });
    const ownerAgent = request.agent(app);
    await registerAndGetToken(ownerAgent, {
      handle: 'email-change-conflict-owner',
      email: 'email-change-conflict@example.com',
      password: 'correct-horse',
    });
    const conflict = await agent.post('/api/auth/confirm-email-change')
      .send({ token: conflictingRequest.token });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ error: 'email already in use' });
    expect(await prisma.user.findUniqueOrThrow({
      where: { id: registration.body.id },
      select: { email: true, emailVerifiedAt: true },
    })).toEqual({ email: 'email-change-token-old@example.com', emailVerifiedAt: null });

    passEmailChangeWait();
    const finalRequest = await requestEmailChangeAndGetToken(agent, {
      currentPassword: 'correct-horse',
      newEmail: 'email-change-token-final@example.com',
    });
    const confirmed = await agent.post('/api/auth/confirm-email-change')
      .send({ token: finalRequest.token });
    expect(confirmed.status).toBe(200);
    const reused = await agent.post('/api/auth/confirm-email-change')
      .send({ token: finalRequest.token });
    expect(reused.status).toBe(400);
    expect(reused.body).toEqual({ error: 'invalid or expired email change token' });
  });
});
