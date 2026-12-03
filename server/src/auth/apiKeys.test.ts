import bcrypt from 'bcryptjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from '../db.js';
import { createApp } from '../index.js';
import { verifyPassword } from './password.js';
import { hashVerificationToken } from './verification.js';

const app = createApp();

afterEach(() => {
  vi.restoreAllMocks();
});

async function registerAndVerify(agent: ReturnType<typeof request.agent>, handle: string) {
  const registration = await agent.post('/api/auth/register').send({
    handle,
    email: `${handle}@example.com`,
    password: 'correct-horse',
  });
  expect(registration.status).toBe(201);
  await prisma.user.update({
    where: { id: registration.body.id },
    data: { emailVerifiedAt: new Date() },
  });
  return registration.body.id as string;
}

describe('API key management', () => {
  it('creates a key once, lists it without secrets, and revokes it by owner', async () => {
    const owner = request.agent(app);
    const otherUser = request.agent(app);
    await registerAndVerify(owner, 'api-key-owner');
    await registerAndVerify(otherUser, 'api-key-other');

    const created = await owner.post('/api/apikeys').send({
      name: 'HappyNotes sync',
      scopes: 'posts:write,posts:read',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: 'HappyNotes sync',
      scopes: 'posts:write,posts:read',
    });
    expect(created.body.key).toMatch(/^emb_[A-Za-z0-9_-]+$/);
    expect(created.body.keyHash).toBeUndefined();

    const stored = await prisma.apiKey.findUnique({ where: { id: created.body.id } });
    expect(stored).not.toBeNull();
    expect(stored!.keyHash).not.toBe(created.body.key);
    expect(await verifyPassword(created.body.key, stored!.keyHash)).toBe(true);

    const listed = await owner.get('/api/apikeys');
    expect(listed.status).toBe(200);
    expect(listed.body.apiKeys).toHaveLength(1);
    expect(listed.body.apiKeys[0]).toMatchObject({
      id: created.body.id,
      name: 'HappyNotes sync',
      scopes: 'posts:write,posts:read',
    });
    expect(listed.body.apiKeys[0].key).toBeUndefined();
    expect(listed.body.apiKeys[0].keyHash).toBeUndefined();

    const forbiddenDelete = await otherUser.delete(`/api/apikeys/${created.body.id}`);
    expect(forbiddenDelete.status).toBe(404);
    const revoked = await owner.delete(`/api/apikeys/${created.body.id}`);
    expect(revoked.status).toBe(204);
    expect((await owner.get('/api/apikeys')).body.apiKeys).toHaveLength(0);
  });

  it('rejects malformed, unknown, and expired bearer keys', async () => {
    const agent = request.agent(app);
    await registerAndVerify(agent, 'api-key-expiry');
    const created = await agent.post('/api/apikeys').send({ name: 'expiring key' });
    expect(created.status).toBe(201);
    expect(created.body.scopes).toBe('');

    const malformed = await request(app)
      .post('/api/posts')
      .set('Authorization', 'Basic not-bearer')
      .send({ text: 'bad', source: 'test', externalId: 'bad' });
    expect(malformed.status).toBe(401);

    const unknown = await request(app)
      .post('/api/posts')
      .set('Authorization', 'Bearer not-a-real-key')
      .send({ text: 'bad', source: 'test', externalId: 'unknown' });
    expect(unknown.status).toBe(401);

    await prisma.apiKey.update({
      where: { id: created.body.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${created.body.key}`)
      .send({ text: 'expired', source: 'test', externalId: 'expired' });
    expect(expired.status).toBe(401);
  });

  it('uses the indexed lookup without bcrypt for upgraded and unknown keys', async () => {
    const agent = request.agent(app);
    await registerAndVerify(agent, 'api-key-indexed');
    const created = await agent.post('/api/apikeys').send({ name: 'indexed key' });
    expect(created.status).toBe(201);

    const stored = await prisma.apiKey.findUnique({ where: { id: created.body.id } });
    expect(stored?.keyLookup).toBe(hashVerificationToken(created.body.key));

    const compare = vi.spyOn(bcrypt, 'compare');
    const valid = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${created.body.key}`)
      .send({ text: 'indexed', source: 'test', externalId: 'indexed' });
    expect(valid.status).toBe(201);

    const unknown = await request(app)
      .post('/api/posts')
      .set('Authorization', 'Bearer not-a-real-key');
    expect(unknown.status).toBe(401);
    expect(compare).not.toHaveBeenCalled();
  });

  it('authenticates a legacy key and upgrades its lookup on first use', async () => {
    const agent = request.agent(app);
    await registerAndVerify(agent, 'api-key-legacy');
    const created = await agent.post('/api/apikeys').send({ name: 'legacy key' });
    expect(created.status).toBe(201);
    await prisma.apiKey.update({
      where: { id: created.body.id },
      data: { keyLookup: null },
    });

    const compare = vi.spyOn(bcrypt, 'compare');
    const response = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${created.body.key}`)
      .send({ text: 'legacy', source: 'test', externalId: 'legacy' });
    expect(response.status).toBe(201);
    expect(compare).toHaveBeenCalledTimes(1);

    const upgraded = await prisma.apiKey.findUnique({ where: { id: created.body.id } });
    expect(upgraded?.keyLookup).toBe(hashVerificationToken(created.body.key));
  });

  it('accepts optional scopes but rejects non-string values', async () => {
    const agent = request.agent(app);
    await registerAndVerify(agent, 'api-key-scope-validation');

    const withoutScopes = await agent.post('/api/apikeys').send({ name: 'scope-less key' });
    expect(withoutScopes.status).toBe(201);
    expect(withoutScopes.body.scopes).toBe('');

    const invalidScopes = await agent.post('/api/apikeys').send({
      name: 'invalid scopes',
      scopes: ['posts:write'],
    });
    expect(invalidScopes.status).toBe(400);
    expect(invalidScopes.body.error).toBe('name is required; scopes must be a string');
  });
});
