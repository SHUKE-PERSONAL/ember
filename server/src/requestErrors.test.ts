import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { prisma } from './db.js';
import { createApp } from './index.js';

const UNHANDLED = '[ember] unhandled error';
const INVALID_CHARACTERS = { error: 'request contains invalid characters' };
const HALF_EMOJI = 'a\ud83d';

let app: ReturnType<typeof createApp>;
let agent: ReturnType<typeof request.agent>;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  app = createApp();
  agent = request.agent(app);
  for (const [client, handle] of [[agent, 'ada'], [request(app), 'grace']] as const) {
    const registration = await client.post('/api/auth/register').send({
      handle,
      email: `${handle}@example.com`,
      password: 'correct-horse',
    });
    expect(registration.status).toBe(201);
  }
  await prisma.user.updateMany({ data: { emailVerifiedAt: new Date() } });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('invalid requests', () => {
  afterEach(async () => {
    expect(log).not.toHaveBeenCalledWith(UNHANDLED, expect.anything());
    expect(await prisma.post.count()).toBe(0);
    expect(await prisma.message.count()).toBe(0);
  });

  describe.each(['/api/posts', '/api/messages/grace'])('POST %s', (path) => {
    it('answers 400 to a body that is not valid JSON', async () => {
      const res = await agent.post(path).type('json').send('{"text": "hello"');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid JSON' });
    });

    it('answers 413 to a body over the limit', async () => {
      const res = await agent.post(path).send({ text: 'a'.repeat(110_000) });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: 'request too large' });
    });

    it.each([['a NUL character', 'a\0b'], ['half an emoji', HALF_EMOJI]])(
      'answers 400 to text with %s',
      async (_name, text) => {
        const res = await agent.post(path).send({ text });
        expect(res.status).toBe(400);
        expect(res.body).toEqual(INVALID_CHARACTERS);
      },
    );
  });

  it('answers 400 to half an emoji in a post sent with an API key', async () => {
    const key = await agent.post('/api/apikeys').send({ name: 'sync' });
    expect(key.status).toBe(201);
    const res = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${key.body.key}`)
      .send({ text: HALF_EMOJI, source: 'happynotes', externalId: '1' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_CHARACTERS);
  });

  it.each(['/api/users/%00', '/api/search?q=%00'])('answers 400 to GET %s', async (path) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(400);
    expect(res.body).toEqual(INVALID_CHARACTERS);
  });

  it('answers 400 to a broken path escape', async () => {
    const res = await request(app).get('/api/users/%E0%A4%A');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid URL encoding' });
  });

  it('answers other request errors with their own status', async () => {
    const res = await agent.post('/api/posts')
      .set('Content-Type', 'application/json; charset=latin1')
      .send('{"text": "hello"}');
    expect(res.status).toBe(415);
    expect(res.body).toEqual({ error: 'invalid request' });
  });
});

it('stores complete emoji, Chinese text, a tab and a line break unchanged', async () => {
  const text = '😀 👨‍👩‍👧 你好，世界\tafter tab\nnext line';
  const res = await agent.post('/api/posts').send({ text });
  expect(res.status).toBe(201);
  expect(res.body.text).toBe(text);
  expect((await prisma.post.findUniqueOrThrow({ where: { id: res.body.id } })).text).toBe(text);
});

it.each([
  ['without a status', {}],
  // How Express reports a missing client build: a server fault, not a bad request.
  ['marked as not exposable', { status: 404, expose: false }],
])('answers 500 to an unexpected error %s and logs it', async (_name, fields) => {
  const error = Object.assign(new Error('database down'), fields);
  vi.spyOn(prisma.user, 'findUnique').mockRejectedValueOnce(error as never);
  const res = await request(app).get('/api/users/ada');
  expect(res.status).toBe(500);
  expect(res.body).toEqual({ error: 'internal server error' });
  expect(log).toHaveBeenCalledWith(UNHANDLED, error);
});
