import bcrypt from 'bcryptjs';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../db.js';
import { createApp } from '../index.js';
import { hashVerificationToken } from './verification.js';

type Agent = ReturnType<typeof request.agent>;

const SIGNED_OUT = { error: 'not authenticated' };

let app: ReturnType<typeof createApp>;
let adaId: string;

async function createUser(handle: string) {
  const user = await prisma.user.create({
    data: {
      handle,
      displayName: handle,
      email: `${handle}@example.com`,
      passwordHash: await bcrypt.hash('old-horse', 4),
    },
  });
  return user.id;
}

async function signIn(handle: string) {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/login').send({ identifier: handle, password: 'old-horse' });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ handle });
  expect(response.body).not.toHaveProperty('sessionVersion');
  return agent;
}

async function expectSignedIn(agent: Agent, id = adaId) {
  const me = await agent.get('/api/me');
  expect(me.status).toBe(200);
  expect(me.body.id).toBe(id);
  expect(me.body).not.toHaveProperty('sessionVersion');
  expect((await agent.get('/api/messages')).status).toBe(200);
}

async function expectSignedOut(agent: Agent) {
  for (const path of ['/api/me', '/api/messages']) {
    const response = await agent.get(path);
    expect(response.status).toBe(401);
    expect(response.body).toEqual(SIGNED_OUT);
  }
}

async function changePassword(agent: Agent) {
  const response = await agent.post('/api/auth/change-password')
    .send({ currentPassword: 'old-horse', newPassword: 'new-horse' });
  expect(response.status).toBe(204);
}

async function resetPassword(agent: Agent) {
  await prisma.passwordReset.create({
    data: {
      userId: adaId,
      tokenHash: hashVerificationToken('reset-token'),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const response = await agent.post('/api/auth/reset-password')
    .send({ token: 'reset-token', newPassword: 'new-horse' });
  expect(response.status).toBe(200);
  expect(response.body.id).toBe(adaId);
  expect(response.body).not.toHaveProperty('sessionVersion');
}

beforeEach(async () => {
  app = createApp();
  // Turns the caller's session into one stored before versions existed.
  app.post('/test/forget-version', (req, res) => {
    delete req.session.sessionVersion;
    res.json(req.session);
  });
  adaId = await createUser('ada');
});

describe('sessions after a password change or reset', () => {
  it('keeps the session that changed the password and ends the other', async () => {
    const own = await signIn('ada');
    const other = await signIn('ada');
    await expectSignedIn(other);

    await changePassword(own);

    await expectSignedIn(own);
    await expectSignedOut(other);
  });

  it('signs in the session that used the reset link and ends every earlier one', async () => {
    const earlier = [await signIn('ada'), await signIn('ada')];
    const own = request.agent(app);

    await resetPassword(own);

    await expectSignedIn(own);
    for (const agent of earlier) await expectSignedOut(agent);
  });

  describe.each([
    ['change', async () => changePassword(await signIn('ada'))],
    ['reset', async () => resetPassword(request.agent(app))],
  ] as const)('password %s', (_name, renewPassword) => {
    it('ends a session stored without a version, which works until then', async () => {
      const legacy = await signIn('ada');
      const stored = await legacy.post('/test/forget-version');
      expect(stored.body.userId).toBe(adaId);
      expect(stored.body).not.toHaveProperty('sessionVersion');
      await expectSignedIn(legacy);

      await renewPassword();

      await expectSignedOut(legacy);
    });

    it("leaves other users' sessions and the user's API keys working", async () => {
      const graceId = await createUser('grace');
      const grace = await signIn('grace');
      const created = await (await signIn('ada')).post('/api/apikeys').send({ name: 'sync' });
      expect(created.status).toBe(201);

      await renewPassword();

      await expectSignedIn(grace, graceId);
      const withKey = await request(app).get('/api/me')
        .set('Authorization', `Bearer ${created.body.key}`);
      expect(withKey.status).toBe(200);
      expect(withKey.body.id).toBe(adaId);
    });

    it('treats an ended session as a visitor where sign-in is optional', async () => {
      const graceId = await createUser('grace');
      const post = await prisma.post.create({ data: { text: 'hello', authorId: graceId } });
      await prisma.like.create({ data: { userId: adaId, postId: post.id } });
      const ended = await signIn('ada');
      expect((await ended.get('/api/timeline')).body.posts).toEqual([]);

      await renewPassword();

      const timeline = await ended.get('/api/timeline');
      expect(timeline.status).toBe(200);
      expect(timeline.body).toEqual((await request(app).get('/api/timeline')).body);
      expect(timeline.body.posts).toMatchObject([{ id: post.id, liked: false }]);
    });
  });

  it('answers 500 when the session user cannot be loaded', async () => {
    const agent = await signIn('ada');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lookup = vi.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(new Error('database down') as never);
    try {
      expect((await agent.get('/api/timeline')).status).toBe(500);
    } finally {
      lookup.mockRestore();
      log.mockRestore();
    }
  });
});
