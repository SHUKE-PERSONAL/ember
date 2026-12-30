import { beforeEach, describe, it, expect } from 'vitest';
import request from 'supertest';
import { prisma } from '../db.js';
import { createApp } from '../index.js';

// A fresh app per test starts with empty registration and login limits.
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  app = createApp();
});

async function registerAndVerify(agent: ReturnType<typeof request.agent>, data: Record<string, string>) {
  const registration = await agent.post('/api/auth/register').send(data);
  expect(registration.status).toBe(201);
  await prisma.user.update({
    where: { id: registration.body.id },
    data: { emailVerifiedAt: new Date() },
  });
  return registration;
}

describe('POST /api/posts', () => {
  it('rejects an unauthenticated request with 401', async () => {
    const res = await request(app).post('/api/posts').send({ text: 'hello' });
    expect(res.status).toBe(401);
  });

  it('creates a post for an authenticated user and returns the post shape', async () => {
    // A supertest agent persists the session cookie across requests.
    const agent = request.agent(app);

    const register = await registerAndVerify(agent, {
      handle: 'ada',
      email: 'ada@example.com',
      password: 'correct-horse',
    });
    expect(register.status).toBe(201);

    const res = await agent.post('/api/posts').send({ text: 'first post' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      text: 'first post',
      author: { handle: 'ada' },
    });
    expect(typeof res.body.id).toBe('string');
    expect(typeof res.body.createdAt).toBe('string');
  });

  it('creates and deduplicates an external post with an API key', async () => {
    const agent = request.agent(app);
    const register = await registerAndVerify(agent, {
      handle: 'external-poster',
      email: 'external-poster@example.com',
      password: 'correct-horse',
    });
    const key = await agent.post('/api/apikeys').send({
      name: 'external integration',
      scopes: 'posts:write',
    });
    expect(key.status).toBe(201);

    const first = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${key.body.key}`)
      .send({ text: 'synced note', source: 'happynotes', externalId: '12345' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      text: 'synced note',
      source: 'happynotes',
      externalId: '12345',
      author: { id: register.body.id },
    });

    const duplicate = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${key.body.key}`)
      .send({ text: 'same note again', source: 'happynotes', externalId: '12345' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({ error: 'source and externalId already exist' });

    // The pair belongs to the account, so a second key of the same owner shares it.
    const secondKey = await agent.post('/api/apikeys').send({ name: 'second integration' });
    expect(secondKey.status).toBe(201);
    const duplicateWithSecondKey = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${secondKey.body.key}`)
      .send({ text: 'same note, other key', source: 'happynotes', externalId: '12345' });
    expect(duplicateWithSecondKey.status).toBe(409);
    expect(duplicateWithSecondKey.body).toEqual({ error: 'source and externalId already exist' });

    const stored = await prisma.post.findMany({ select: { id: true, text: true } });
    expect(stored).toEqual([{ id: first.body.id, text: 'synced note' }]);
  });

  it('lets different accounts use the same source and externalId', async () => {
    for (const handle of ['first-syncer', 'second-syncer']) {
      const agent = request.agent(app);
      const register = await registerAndVerify(agent, {
        handle,
        email: `${handle}@example.com`,
        password: 'correct-horse',
      });
      const key = await agent.post('/api/apikeys').send({ name: 'sync' });
      expect(key.status).toBe(201);

      const created = await request(app)
        .post('/api/posts')
        .set('Authorization', `Bearer ${key.body.key}`)
        .send({ text: `note from ${handle}`, source: 'happynotes', externalId: '1' });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        source: 'happynotes',
        externalId: '1',
        author: { id: register.body.id },
      });
    }
  });
});

describe('anonymous browsing', () => {
  it('opens public reads with neutral viewer state and keeps writes private', async () => {
    const author = request.agent(app);
    await registerAndVerify(author, {
      handle: 'anonymous-author',
      email: 'anonymous-author@example.com',
      password: 'correct-horse',
    });
    const created = await author.post('/api/posts').send({ text: 'public #anonymous post' });
    expect(created.status).toBe(201);
    const unrelatedAuthor = request.agent(app);
    await registerAndVerify(unrelatedAuthor, {
      handle: 'unrelated-author',
      email: 'unrelated-author@example.com',
      password: 'correct-horse',
    });
    const unrelatedPost = await unrelatedAuthor.post('/api/posts').send({ text: 'another public post' });
    expect(unrelatedPost.status).toBe(201);

    const anonymous = request(app);
    const timeline = await anonymous.get('/api/timeline');
    expect(timeline.status).toBe(200);
    expect(timeline.body.posts).toHaveLength(2);
    expect(timeline.body.posts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: created.body.id,
        liked: false,
        reposted: false,
      }),
      expect.objectContaining({
        id: unrelatedPost.body.id,
        liked: false,
        reposted: false,
      }),
    ]));

    const topic = await anonymous.get('/api/topics/anonymous/posts');
    expect(topic.status).toBe(200);
    expect(topic.body.posts[0]).toMatchObject({
      id: created.body.id,
      liked: false,
      reposted: false,
    });

    const search = await anonymous.get('/api/search').query({ q: 'anonymous' });
    expect(search.status).toBe(200);
    expect(search.body.posts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: created.body.id, liked: false, reposted: false }),
    ]));

    const detail = await anonymous.get(`/api/posts/${created.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.post).toMatchObject({ liked: false, reposted: false });

    const profile = await anonymous.get('/api/users/anonymous-author');
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({ handle: 'anonymous-author', isFollowing: false });

    const profilePosts = await anonymous.get('/api/users/anonymous-author/posts');
    expect(profilePosts.status).toBe(200);
    expect(profilePosts.body.posts[0]).toMatchObject({ liked: false, reposted: false });

    const writes = await Promise.all([
      anonymous.post('/api/posts').send({ text: 'should be private' }),
      anonymous.post(`/api/posts/${created.body.id}/reply`).send({ text: 'should be private' }),
      anonymous.post(`/api/posts/${created.body.id}/like`),
      anonymous.delete(`/api/posts/${created.body.id}/like`),
      anonymous.post(`/api/posts/${created.body.id}/repost`),
      anonymous.delete(`/api/posts/${created.body.id}/repost`),
      anonymous.post('/api/users/anonymous-author/follow'),
      anonymous.delete('/api/users/anonymous-author/follow'),
      anonymous.get('/api/messages'),
      anonymous.get('/api/messages/anonymous-author'),
      anonymous.post('/api/messages/anonymous-author').send({ text: 'should be private' }),
    ]);
    expect(writes.map((response) => response.status)).toEqual(Array(11).fill(401));
  });
});

describe('timeline scope', () => {
  // Newest first: c and a by a stranger, b by the reader.
  async function seed() {
    const reader = await signUp('scope-reader');
    const stranger = await signUp('scope-stranger');
    await prisma.post.createMany({
      data: [
        { id: 'c', authorId: stranger.id, second: 3 },
        { id: 'b', authorId: reader.id, second: 2 },
        { id: 'a', authorId: stranger.id, second: 1 },
      ].map(({ second, ...row }) => ({
        ...row,
        text: `post ${row.id}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
      })),
    });
    return { reader, stranger };
  }

  const idsOf = (res: request.Response) => res.body.posts.map((post: { id: string }) => post.id);

  it('lists everyone with the viewer\'s own state and keeps the default list', async () => {
    const { reader, stranger } = await seed();
    expect((await reader.agent.post('/api/posts/a/like')).status).toBe(200);
    expect((await stranger.agent.post('/api/posts/c/like')).status).toBe(200);
    // Stored directly so its time, and so its place in the list, is fixed.
    await prisma.post.create({
      data: {
        id: 'r',
        authorId: reader.id,
        text: '',
        repostOfId: 'a',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 4)),
      },
    });

    const everyone = await reader.agent.get('/api/timeline?scope=everyone');
    expect(everyone.status).toBe(200);
    expect(idsOf(everyone)).toEqual(['r', 'c', 'b', 'a']);
    expect(everyone.body.nextCursor).toBeNull();
    expect(everyone.body.posts[1]).toMatchObject({ likeCount: 1, liked: false, reposted: false });
    expect(everyone.body.posts[3]).toMatchObject({ likeCount: 1, liked: true, reposted: true });

    const byDefault = await reader.agent.get('/api/timeline');
    expect(byDefault.status).toBe(200);
    expect(idsOf(byDefault)).toEqual(['r', 'b']);
  });

  it('pages through everyone\'s posts', async () => {
    const { reader } = await seed();
    const page = (cursor?: string) => reader.agent
      .get('/api/timeline')
      .query({ scope: 'everyone', limit: 2, ...(cursor ? { cursor } : {}) });

    const first = await page();
    expect(idsOf(first)).toEqual(['c', 'b']);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await page(first.body.nextCursor);
    expect(idsOf(second)).toEqual(['a']);
    expect(second.body.nextCursor).toBeNull();
  });

  it('gives visitors every post with or without the scope', async () => {
    await seed();
    for (const path of ['/api/timeline', '/api/timeline?scope=everyone']) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(200);
      expect(idsOf(res), path).toEqual(['c', 'b', 'a']);
    }
  });

  it('rejects any other scope', async () => {
    const { agent } = await signUp('scope-reader');
    for (const client of [agent, request(app)]) {
      for (const query of ['scope=following', 'scope=', 'scope=everyone&scope=everyone']) {
        const res = await client.get(`/api/timeline?${query}`);
        expect(res.status, query).toBe(400);
        expect(res.body, query).toEqual({ error: 'invalid scope' });
      }
    }
  });
});

describe('email activation posting gate', () => {
  it('blocks post creation actions while leaving likes and follows available', async () => {
    const unverified = request.agent(app);
    const verified = request.agent(app);
    await unverified.post('/api/auth/register').send({
      handle: 'unverified-poster',
      email: 'unverified-poster@example.com',
      password: 'correct-horse',
    });
    await registerAndVerify(verified, {
      handle: 'verified-author',
      email: 'verified-author@example.com',
      password: 'correct-horse',
    });

    const original = await verified.post('/api/posts').send({ text: 'activation target' });
    expect(original.status).toBe(201);
    const post = await unverified.post('/api/posts').send({ text: 'blocked post' });
    expect(post.status).toBe(403);
    expect(post.body).toEqual({ error: 'email not verified' });

    const reply = await unverified.post(`/api/posts/${original.body.id}/reply`).send({ text: 'blocked reply' });
    expect(reply.status).toBe(403);
    expect(reply.body).toEqual({ error: 'email not verified' });
    const repost = await unverified.post(`/api/posts/${original.body.id}/repost`);
    expect(repost.status).toBe(403);
    expect(repost.body).toEqual({ error: 'email not verified' });

    const like = await unverified.post(`/api/posts/${original.body.id}/like`);
    expect(like.status).toBe(200);
    const follow = await unverified.post('/api/users/verified-author/follow');
    expect(follow.status).toBe(200);
  });

  it('reads cooldown settings per request and falls back safely for invalid values', async () => {
    const previousCooldown = process.env.POST_COOLDOWN_SECONDS;
    const agent = request.agent(app);
    await registerAndVerify(agent, {
      handle: 'cooldown-user',
      email: 'cooldown-user@example.com',
      password: 'correct-horse',
    });

    try {
      process.env.POST_COOLDOWN_SECONDS = '3600';
      const blocked = await agent.post('/api/posts').send({ text: 'wait' });
      expect(blocked.status).toBe(403);
      expect(blocked.body.error).toBe('posting cooldown');
      expect(blocked.body.retryAfterSeconds).toEqual(expect.any(Number));
      expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);

      process.env.POST_COOLDOWN_SECONDS = 'not-a-number';
      const invalidValue = await agent.post('/api/posts').send({ text: 'invalid is safe' });
      expect(invalidValue.status).toBe(201);

      process.env.POST_COOLDOWN_SECONDS = '0';
      const reset = await agent.post('/api/posts').send({ text: 'cooldown reset' });
      expect(reset.status).toBe(201);
    } finally {
      if (previousCooldown === undefined) delete process.env.POST_COOLDOWN_SECONDS;
      else process.env.POST_COOLDOWN_SECONDS = previousCooldown;
    }
  });
});

describe('user profiles and follows', () => {
  it('returns a profile, keeps authored posts scoped, and updates follow state', async () => {
    const author = request.agent(app);
    const follower = request.agent(app);

    await registerAndVerify(author, {
      handle: 'profile-author',
      displayName: 'Profile Author',
      email: 'profile-author@example.com',
      password: 'correct-horse',
      bio: 'Writes posts',
    });
    await author.post('/api/posts').send({ text: 'author post' });
    await registerAndVerify(follower, {
      handle: 'profile-follower',
      email: 'profile-follower@example.com',
      password: 'correct-horse',
    });
    await follower.post('/api/posts').send({ text: 'follower post' });

    const initial = await follower.get('/api/users/profile-author');
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({
      handle: 'profile-author',
      displayName: 'Profile Author',
      bio: 'Writes posts',
      followerCount: 0,
      followingCount: 0,
      isFollowing: false,
    });

    const posts = await follower.get('/api/users/profile-author/posts');
    expect(posts.status).toBe(200);
    expect(posts.body.posts).toHaveLength(1);
    expect(posts.body.posts[0]).toMatchObject({
      text: 'author post',
      author: { handle: 'profile-author' },
    });

    const followed = await follower.post('/api/users/profile-author/follow');
    expect(followed.status).toBe(200);
    expect(followed.body).toMatchObject({
      followerCount: 1,
      isFollowing: true,
    });

    const timeline = await follower.get('/api/timeline');
    expect(timeline.body.posts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        text: 'author post',
        author: expect.objectContaining({ handle: 'profile-author' }),
      }),
    ]));

    const unfollowed = await follower.delete('/api/users/profile-author/follow');
    expect(unfollowed.status).toBe(200);
    expect(unfollowed.body).toMatchObject({
      followerCount: 0,
      isFollowing: false,
    });
  });

  it('serves the profile, posts and follow routes whatever the capitals in the handle', async () => {
    const author = request.agent(app);
    const follower = request.agent(app);
    await registerAndVerify(author, {
      handle: 'Ada', email: 'ada@example.com', password: 'correct-horse',
    });
    await registerAndVerify(follower, {
      handle: 'grace', email: 'grace@example.com', password: 'correct-horse',
    });
    await author.post('/api/posts').send({ text: 'author post' });

    expect((await follower.get('/api/users/ada')).body).toMatchObject({ handle: 'Ada' });
    const posts = await follower.get('/api/users/ada/posts');
    expect(posts.body.posts).toMatchObject([{ text: 'author post', author: { handle: 'Ada' } }]);
    expect((await follower.post('/api/users/ada/follow')).body)
      .toMatchObject({ handle: 'Ada', followerCount: 1, isFollowing: true });
    expect((await follower.delete('/api/users/ada/follow')).body)
      .toMatchObject({ handle: 'Ada', followerCount: 0, isFollowing: false });
    expect((await author.post('/api/users/ada/follow')).status).toBe(400);
  });

  it('rejects self-follow and paginates profile posts', async () => {
    const agent = request.agent(app);
    await registerAndVerify(agent, {
      handle: 'pagination-author',
      email: 'pagination-author@example.com',
      password: 'correct-horse',
    });
    await agent.post('/api/posts').send({ text: 'page one' });
    await agent.post('/api/posts').send({ text: 'page two' });
    await agent.post('/api/posts').send({ text: 'page three' });

    const selfFollow = await agent.post('/api/users/pagination-author/follow');
    expect(selfFollow.status).toBe(400);

    const firstPage = await agent
      .get('/api/users/pagination-author/posts')
      .query({ limit: 2 });
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.posts).toHaveLength(2);
    expect(firstPage.body.nextCursor).toEqual(expect.any(String));

    const secondPage = await agent
      .get('/api/users/pagination-author/posts')
      .query({ limit: 2, cursor: firstPage.body.nextCursor });
    expect(secondPage.status).toBe(200);
    expect(secondPage.body.posts).toHaveLength(1);
    expect(secondPage.body.nextCursor).toBeNull();
    expect([
      ...firstPage.body.posts,
      ...secondPage.body.posts,
    ].map((post: { text: string }) => post.text).sort()).toEqual([
      'page one',
      'page three',
      'page two',
    ]);
  });
});

describe('post interactions', () => {
  it('supports idempotent likes and full-text replies on post detail', async () => {
    const author = request.agent(app);
    const liker = request.agent(app);

    await registerAndVerify(author, {
      handle: 'interaction-author',
      email: 'interaction-author@example.com',
      password: 'correct-horse',
    });
    await registerAndVerify(liker, {
      handle: 'interaction-liker',
      email: 'interaction-liker@example.com',
      password: 'correct-horse',
    });

    const created = await author.post('/api/posts').send({ text: 'the original' });
    expect(created.status).toBe(201);
    const postId = created.body.id;

    const firstLike = await liker.post(`/api/posts/${postId}/like`);
    expect(firstLike.status).toBe(200);
    expect(firstLike.body).toEqual({ liked: true, likeCount: 1 });
    const duplicateLike = await liker.post(`/api/posts/${postId}/like`);
    expect(duplicateLike.body).toEqual({ liked: true, likeCount: 1 });

    const unlike = await liker.delete(`/api/posts/${postId}/like`);
    expect(unlike.body).toEqual({ liked: false, likeCount: 0 });
    const duplicateUnlike = await liker.delete(`/api/posts/${postId}/like`);
    expect(duplicateUnlike.body).toEqual({ liked: false, likeCount: 0 });

    const longReplyText = '界'.repeat(141);
    const reply = await liker.post(`/api/posts/${postId}/reply`).send({ text: longReplyText });
    expect(reply.status).toBe(201);
    expect(reply.body.text).toBe(longReplyText);
    expect(reply.body.replyToId).toBe(postId);

    const tooLong = await liker
      .post(`/api/posts/${postId}/reply`)
      .send({ text: '界'.repeat(1025) });
    expect(tooLong.status).toBe(422);

    const detail = await author.get(`/api/posts/${postId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.post.text).toBe('the original');
    expect(detail.body.replies).toHaveLength(1);
    expect(detail.body.replies[0].text).toBe(longReplyText);

    const timeline = await liker.get('/api/timeline');
    expect(timeline.body.posts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: reply.body.id, text: longReplyText }),
    ]));
  });

  it('creates one repost and delivers it to a reposter follower', async () => {
    const author = request.agent(app);
    const reposter = request.agent(app);
    const follower = request.agent(app);

    await registerAndVerify(author, {
      handle: 'repost-author',
      email: 'repost-author@example.com',
      password: 'correct-horse',
    });
    await registerAndVerify(reposter, {
      handle: 'reposter',
      email: 'reposter@example.com',
      password: 'correct-horse',
    });
    await registerAndVerify(follower, {
      handle: 'repost-follower',
      email: 'repost-follower@example.com',
      password: 'correct-horse',
    });
    await follower.post('/api/users/reposter/follow');

    const original = await author.post('/api/posts').send({ text: 'share this' });
    const first = await reposter.post(`/api/posts/${original.body.id}/repost`);
    expect(first.status).toBe(201);
    expect(first.body.reposted).toBe(true);
    expect(first.body.post.repostOf).toMatchObject({
      id: original.body.id,
      text: 'share this',
    });

    const duplicate = await reposter.post(`/api/posts/${original.body.id}/repost`);
    expect(duplicate.status).toBe(201);
    expect(duplicate.body.post.id).toBe(first.body.post.id);

    const reposts = await reposter.get('/api/users/reposter/posts');
    expect(reposts.body.posts.filter((post: { repostOfId: string | null }) => post.repostOfId).length)
      .toBe(1);

    const timeline = await follower.get('/api/timeline');
    expect(timeline.body.posts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: first.body.post.id,
        author: expect.objectContaining({ handle: 'reposter' }),
        repostOf: expect.objectContaining({
          id: original.body.id,
          text: 'share this',
        }),
      }),
    ]));

    const repostLike = await follower.post(`/api/posts/${first.body.post.id}/like`);
    expect(repostLike.body).toEqual({ liked: true, likeCount: 1 });
    const unrepost = await reposter.delete(`/api/posts/${original.body.id}/repost`);
    expect(unrepost.body).toEqual({ reposted: false });
    const duplicateUnrepost = await reposter.delete(`/api/posts/${original.body.id}/repost`);
    expect(duplicateUnrepost.body).toEqual({ reposted: false });
  });
});

describe('actions on a repost', () => {
  // B (reposter) reposts A's post P as wrapper W; C is a third user.
  async function setUpRepost() {
    const author = request.agent(app);
    const reposter = request.agent(app);
    const third = request.agent(app);
    for (const [agent, handle] of [
      [author, 'pointer-author'],
      [reposter, 'pointer-reposter'],
      [third, 'pointer-third'],
    ] as const) {
      await registerAndVerify(agent, {
        handle,
        email: `${handle}@example.com`,
        password: 'correct-horse',
      });
    }
    await third.post('/api/users/pointer-author/follow');
    await third.post('/api/users/pointer-reposter/follow');

    const original = await author.post('/api/posts').send({ text: 'the original' });
    expect(original.status).toBe(201);
    const repost = await reposter.post(`/api/posts/${original.body.id}/repost`);
    expect(repost.status).toBe(201);
    return {
      author,
      reposter,
      third,
      originalId: original.body.id as string,
      repostId: repost.body.post.id as string,
    };
  }

  async function listed(agent: ReturnType<typeof request.agent>, path: string, id: string) {
    const res = await agent.get(path);
    expect(res.status).toBe(200);
    const post = res.body.posts.find((row: { id: string }) => row.id === id);
    expect(post).toBeDefined();
    return post;
  }

  it('shows the viewer repost state of the original without changing the response shape', async () => {
    const { reposter, third, originalId, repostId } = await setUpRepost();

    for (const path of ['/api/timeline', '/api/users/pointer-reposter/posts']) {
      const own = await listed(reposter, path, repostId);
      expect(own).toMatchObject({
        reposted: true,
        repostOfId: originalId,
        author: { handle: 'pointer-reposter' },
      });
      expect(Object.keys(own).sort()).toEqual([
        'author', 'createdAt', 'externalId', 'id', 'likeCount', 'liked',
        'replyTo', 'replyToId', 'repostOf', 'repostOfId', 'reposted', 'source', 'text',
      ]);
      expect(Object.keys(own.repostOf).sort()).toEqual([
        'author', 'createdAt', 'externalId', 'id', 'replyTo', 'replyToId', 'repostOfId', 'source', 'text',
      ]);

      expect(await listed(third, path, repostId)).toMatchObject({ reposted: false });
    }
  });

  it('likes and unlikes the original through either id', async () => {
    const { third, originalId, repostId } = await setUpRepost();

    const expectBoth = async (state: { liked: boolean; likeCount: number }) => {
      expect(await listed(third, '/api/timeline', originalId)).toMatchObject(state);
      expect(await listed(third, '/api/timeline', repostId)).toMatchObject(state);
    };

    for (const unlikeId of [repostId, originalId]) {
      const liked = await third.post(`/api/posts/${repostId}/like`);
      expect(liked.body).toEqual({ liked: true, likeCount: 1 });
      const again = await third.post(`/api/posts/${originalId}/like`);
      expect(again.body).toEqual({ liked: true, likeCount: 1 });
      await expectBoth({ liked: true, likeCount: 1 });

      const unliked = await third.delete(`/api/posts/${unlikeId}/like`);
      expect(unliked.body).toEqual({ liked: false, likeCount: 0 });
      await expectBoth({ liked: false, likeCount: 0 });
    }
  });

  it('keeps replies and likes on the original after the repost is undone', async () => {
    const { author, reposter, third, originalId, repostId } = await setUpRepost();

    const reply = await third.post(`/api/posts/${repostId}/reply`).send({ text: 'a reply' });
    expect(reply.status).toBe(201);
    expect(reply.body.replyToId).toBe(originalId);
    await third.post(`/api/posts/${repostId}/like`);

    const expectOriginal = async () => {
      const detail = await author.get(`/api/posts/${originalId}`);
      expect(detail.status).toBe(200);
      expect(detail.body.post.likeCount).toBe(1);
      expect(detail.body.replies).toHaveLength(1);
      expect(detail.body.replies[0]).toMatchObject({ id: reply.body.id, replyToId: originalId });
    };
    await expectOriginal();

    const unrepost = await reposter.delete(`/api/posts/${repostId}/repost`);
    expect(unrepost.body).toEqual({ reposted: false });
    expect((await reposter.get(`/api/posts/${repostId}`)).status).toBe(404);
    await expectOriginal();
  });

  it('opens and reposts the original through a repost id', async () => {
    const { third, reposter, originalId, repostId } = await setUpRepost();
    const reply = await third.post(`/api/posts/${originalId}/reply`).send({ text: 'a reply' });

    const detail = await reposter.get(`/api/posts/${repostId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.post).toMatchObject({
      id: originalId,
      text: 'the original',
      repostOf: null,
      reposted: true,
    });
    expect(detail.body.replies.map((row: { id: string }) => row.id)).toEqual([reply.body.id]);

    const second = await third.post(`/api/posts/${repostId}/repost`);
    expect(second.status).toBe(201);
    expect(second.body.post).toMatchObject({
      repostOfId: originalId,
      repostOf: { id: originalId },
      reposted: true,
    });

    // Undoing through someone else's repost id removes only the caller's own.
    const undone = await third.delete(`/api/posts/${repostId}/repost`);
    expect(undone.body).toEqual({ reposted: false });
    expect((await third.get(`/api/posts/${second.body.post.id}`)).status).toBe(404);
    expect(await listed(reposter, '/api/timeline', repostId)).toMatchObject({ reposted: true });
  });
});

describe('replyTo on returned posts', () => {
  it('names the parent of a reply on every endpoint and is null otherwise', async () => {
    const parentAuthor = request.agent(app);
    const replier = request.agent(app);
    const parentUser = await registerAndVerify(parentAuthor, {
      handle: 'parent-author',
      displayName: 'Parent Author',
      email: 'parent-author@example.com',
      password: 'correct-horse',
    });
    await registerAndVerify(replier, {
      handle: 'replier',
      email: 'replier@example.com',
      password: 'correct-horse',
    });
    const parent = await parentAuthor.post('/api/posts').send({ text: 'parent #thread' });
    const reply = await replier.post(`/api/posts/${parent.body.id}/reply`).send({ text: 'reply #thread' });
    expect(reply.status).toBe(201);
    const repost = await replier.post(`/api/posts/${reply.body.id}/repost`);
    expect(repost.status).toBe(201);

    // toEqual on the whole object also rules out an email field.
    const replyTo = {
      id: parent.body.id,
      author: { id: parentUser.body.id, handle: 'parent-author', displayName: 'Parent Author' },
    };
    expect(parent.body.replyTo).toBeNull();
    expect(reply.body.replyTo).toEqual(replyTo);

    const find = async (path: string, id: string) => {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      const post = res.body.posts.find((row: { id: string }) => row.id === id);
      expect(post, `${id} in ${path}`).toBeDefined();
      return post;
    };
    for (const [replyPath, parentPath] of [
      ['/api/timeline', '/api/timeline'],
      ['/api/users/replier/posts', '/api/users/parent-author/posts'],
      ['/api/topics/thread/posts', '/api/topics/thread/posts'],
      ['/api/search?q=thread', '/api/search?q=thread'],
    ]) {
      expect((await find(replyPath, reply.body.id)).replyTo).toEqual(replyTo);
      expect((await find(parentPath, parent.body.id)).replyTo).toBeNull();
    }

    const parentDetail = await request(app).get(`/api/posts/${parent.body.id}`);
    expect(parentDetail.body.post.replyTo).toBeNull();
    expect(parentDetail.body.replies[0].replyTo).toEqual(replyTo);
    const replyDetail = await request(app).get(`/api/posts/${reply.body.id}`);
    expect(replyDetail.body.post.replyTo).toEqual(replyTo);

    const reposted = await find('/api/timeline', repost.body.post.id);
    expect(reposted.replyTo).toBeNull();
    expect(reposted.repostOf.replyTo).toEqual(replyTo);
  });
});

describe('mentions, topics, and search', () => {
  it('lists exact topic matches newest first and finds users and posts', async () => {
    const agent = request.agent(app);
    await registerAndVerify(agent, {
      handle: 'search-user',
      displayName: 'Search Person',
      email: 'search-user@example.com',
      password: 'correct-horse',
    });

    const older = await agent.post('/api/posts').send({
      text: 'older #Ember post, with @search-user and https://example.com/#ember',
    });
    const newer = await agent.post('/api/posts').send({
      text: 'newer #ember post',
    });
    await agent.post('/api/posts').send({ text: '#embers is different' });
    await agent.post('/api/posts').send({ text: 'https://example.com/@ada#ember' });
    await agent.post('/api/posts').send({ text: 'https://example.com/#ember' });

    const topic = await agent.get('/api/topics/ember/posts');
    expect(topic.status).toBe(200);
    expect(topic.body.posts.map((post: { id: string }) => post.id)).toEqual([
      newer.body.id,
      older.body.id,
    ]);
    expect(topic.body.posts[0].text).toBe('newer #ember post');

    const search = await agent.get('/api/search').query({ q: 'search' });
    expect(search.status).toBe(200);
    expect(search.body.users).toEqual([
      expect.objectContaining({ handle: 'search-user', displayName: 'Search Person' }),
    ]);
    expect(search.body.posts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: older.body.id }),
    ]));

    const empty = await agent.get('/api/search').query({ q: '   ' });
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ posts: [], users: [], nextCursor: null });
  });

  describe('literal matching', () => {
    const createUser = (handle: string, displayName = 'Someone') =>
      prisma.user.create({
        data: { handle, displayName, email: `${handle}@example.com`, passwordHash: 'unused' },
      });

    // Later texts get later timestamps, so results list them in reverse.
    async function createPosts(authorId: string, texts: string[]) {
      const start = Date.now();
      await prisma.post.createMany({
        data: texts.map((text, index) => ({ authorId, text, createdAt: new Date(start + index) })),
      });
    }

    async function search(q: string, page: Record<string, string | number> = {}) {
      const res = await request(app).get('/api/search').query({ q, ...page });
      expect(res.status).toBe(200);
      return {
        texts: res.body.posts.map((post: { text: string }) => post.text) as string[],
        handles: res.body.users.map((user: { handle: string }) => user.handle) as string[],
        nextCursor: res.body.nextCursor as string | null,
      };
    }

    it.each([
      ['100%', '100% sure', '100 people'],
      ['snake_case', 'a snake_case name', 'a snakeXcase name'],
      ['\\', 'C:\\temp', 'C:/temp'],
      ['\\%', 'escaped \\% sign', 'escaped \\ and % apart'],
    ])('finds only posts containing %j as typed', async (query, match, other) => {
      const author = await createUser('writer');
      await createPosts(author.id, [match, other]);

      expect((await search(query)).texts).toEqual([match]);
    });

    it('matches "_" literally in post text, handles and display names', async () => {
      const writer = await createUser('writer');
      const underscoreHandle = await createUser('a_b');
      const underscoreName = await createUser('named', 'Under_score');
      const plain = await createUser('axb');
      await createPosts(writer.id, ['plain text', 'some_text']);
      await createPosts(underscoreHandle.id, ['by handle']);
      await createPosts(underscoreName.id, ['by display name']);
      await createPosts(plain.id, ['by axb']);

      const underscore = await search('_');
      expect(underscore.handles).toEqual(['a_b', 'named']);
      expect(underscore.texts.sort()).toEqual(['by display name', 'by handle', 'some_text']);
      expect((await search('a_b')).handles).toEqual(['a_b']);
    });

    it('ignores a leading "@" for people but not for posts', async () => {
      const writer = await createUser('writer');
      const ada = await createUser('ada');
      await createUser('a_b');
      await createUser('axb');
      await createPosts(writer.id, ['hi @ada', 'hi ada']);
      await createPosts(ada.id, ['written by ada']);

      expect((await search('@a_b')).handles).toEqual(['a_b']);
      expect((await search('@A_B')).handles).toEqual(['a_b']);
      expect(await search('@ada')).toMatchObject({ handles: ['ada'], texts: ['hi @ada'] });
      expect(await search('@')).toMatchObject({ handles: [], texts: ['hi @ada'] });
    });

    it('ignores case and pages through literal matches', async () => {
      const author = await createUser('writer', 'Grace Hopper');
      await createPosts(author.id, ['100% one', '100 people', '100% two', '100% three', 'Hello World']);

      expect((await search('hELLO wORLD')).texts).toEqual(['Hello World']);
      expect((await search('gRACE')).handles).toEqual(['writer']);

      const first = await search('100%', { limit: 2 });
      expect(first.texts).toEqual(['100% three', '100% two']);
      expect(first.nextCursor).not.toBeNull();
      const second = await search('100%', { limit: 2, cursor: first.nextCursor! });
      expect(second).toMatchObject({ texts: ['100% one'], nextCursor: null });
    });
  });
});

type Agent = ReturnType<typeof request.agent>;

async function signUp(handle: string) {
  const agent = request.agent(app);
  const registration = await registerAndVerify(agent, {
    handle,
    email: `${handle}@example.com`,
    password: 'correct-horse',
  });
  return { agent, id: registration.body.id as string };
}

async function createPost(agent: Agent, text: string) {
  const created = await agent.post('/api/posts').send({ text });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

const snapshot = async () => ({
  posts: await prisma.post.findMany({ orderBy: { id: 'asc' } }),
  likes: await prisma.like.findMany({ orderBy: [{ postId: 'asc' }, { userId: 'asc' }] }),
});

async function createKey(agent: Agent, name = 'sync') {
  const created = await agent.post('/api/apikeys').send({ name });
  expect(created.status).toBe(201);
  return created.body as { id: string; key: string };
}

const postWithKey = (key: string, externalId = '1') => request(app)
  .post('/api/posts')
  .set('Authorization', `Bearer ${key}`)
  .send({ text: 'synced note', source: 'happynotes', externalId });

async function createPostWithKey(key: string, externalId?: string) {
  const created = await postWithKey(key, externalId);
  expect(created.status).toBe(201);
  return created.body.id as string;
}

describe('DELETE /api/posts/:id', () => {
  it('rejects everyone but the author, and unknown or repost ids, without changing data', async () => {
    const author = await signUp('delete-author');
    const other = await signUp('delete-other');
    const postId = await createPost(author.agent, 'still here');
    await other.agent.post(`/api/posts/${postId}/like`);
    const repost = await other.agent.post(`/api/posts/${postId}/repost`);
    const repostId = repost.body.post.id as string;
    const before = await snapshot();
    expect(before.posts).toHaveLength(2);
    expect(before.likes).toHaveLength(1);

    expect((await request(app).delete(`/api/posts/${postId}`)).status).toBe(401);
    expect((await other.agent.delete(`/api/posts/${postId}`)).status).toBe(403);
    expect((await author.agent.delete('/api/posts/no-such-post')).status).toBe(404);
    // Neither the original's author nor the reposter can delete by the repost id.
    expect((await author.agent.delete(`/api/posts/${repostId}`)).status).toBe(404);
    expect((await other.agent.delete(`/api/posts/${repostId}`)).status).toBe(404);

    expect(await snapshot()).toEqual(before);
  });

  it('removes the post and its reposts everywhere and keeps replies by others', async () => {
    const author = await signUp('delete-author');
    const other = await signUp('delete-other');
    await other.agent.post('/api/users/delete-author/follow');
    const postId = await createPost(author.agent, 'regrettable #oops');
    const keptId = await createPost(author.agent, 'unrelated #oops');
    await other.agent.post(`/api/posts/${keptId}/like`);
    await other.agent.post(`/api/posts/${postId}/like`);
    const reply = await other.agent.post(`/api/posts/${postId}/reply`).send({ text: 'my answer #oops' });
    const ownRepost = await author.agent.post(`/api/posts/${postId}/repost`);
    const repost = await other.agent.post(`/api/posts/${postId}/repost`);
    // New likes land on the original, but older rows can sit on the repost.
    await prisma.like.create({ data: { userId: author.id, postId: repost.body.post.id } });

    const deleted = await author.agent.delete(`/api/posts/${postId}`);
    expect(deleted.status).toBe(204);

    for (const id of [postId, ownRepost.body.post.id, repost.body.post.id]) {
      expect((await other.agent.get(`/api/posts/${id}`)).status).toBe(404);
    }
    const listedIds = async (path: string) => {
      const res = await other.agent.get(path);
      expect(res.status).toBe(200);
      return res.body.posts.map((post: { id: string }) => post.id).sort();
    };
    const remaining = [keptId, reply.body.id].sort();
    expect(await listedIds('/api/timeline')).toEqual(remaining);
    expect(await listedIds('/api/topics/oops/posts')).toEqual(remaining);
    expect(await listedIds('/api/search?q=delete-')).toEqual(remaining);
    expect(await listedIds('/api/users/delete-author/posts')).toEqual([keptId]);
    expect(await listedIds('/api/users/delete-other/posts')).toEqual([reply.body.id]);

    const keptReply = await other.agent.get(`/api/posts/${reply.body.id}`);
    expect(keptReply.status).toBe(200);
    expect(keptReply.body.post).toMatchObject({
      text: 'my answer #oops',
      replyToId: null,
      replyTo: null,
    });
    expect(await prisma.like.findMany({ select: { postId: true } })).toEqual([{ postId: keptId }]);
  });

  it('lets an unverified author delete a reply and leaves its parent alone', async () => {
    const author = await signUp('delete-author');
    const other = await signUp('delete-other');
    const parentId = await createPost(other.agent, 'the parent');
    const reply = await author.agent.post(`/api/posts/${parentId}/reply`).send({ text: 'a typo' });
    await prisma.user.update({ where: { id: author.id }, data: { emailVerifiedAt: null } });

    expect((await author.agent.delete(`/api/posts/${reply.body.id}`)).status).toBe(204);

    const parent = await other.agent.get(`/api/posts/${parentId}`);
    expect(parent.status).toBe(200);
    expect(parent.body.replies).toEqual([]);
  });

  it('removes a repost that is being created while the delete runs', async () => {
    const author = await signUp('delete-author');
    const other = await signUp('delete-other');
    const postId = await createPost(author.agent, 'going away');

    let deletion: Promise<{ status: number }> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.post.create({ data: { authorId: other.id, text: '', repostOfId: postId } });
      deletion = author.agent.delete(`/api/posts/${postId}`).then((res) => res);
      // Let the delete reach the database while this repost is uncommitted.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    expect((await deletion)?.status).toBe(204);
    expect(await prisma.post.count()).toBe(0);
  });

  it('keeps paging after the last loaded post is deleted', async () => {
    const author = await signUp('delete-author');
    // The two middle posts share a timestamp, so their order rests on the id.
    const ids = ['d', 'c', 'b', 'a'];
    const seconds = [3, 2, 2, 1];
    const seed = () => prisma.post.createMany({
      data: ids.map((id, index) => ({
        id,
        authorId: author.id,
        text: `${id} #paging`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds[index])),
      })),
    });

    for (const path of [
      '/api/timeline',
      '/api/users/delete-author/posts',
      '/api/topics/paging/posts',
      '/api/search?q=paging',
    ]) {
      await prisma.post.deleteMany();
      await seed();
      const page = async (cursor?: string) => {
        const res = await author.agent.get(path).query({ limit: 2, ...(cursor ? { cursor } : {}) });
        expect(res.status, path).toBe(200);
        return {
          ids: res.body.posts.map((post: { id: string }) => post.id),
          nextCursor: res.body.nextCursor,
        };
      };

      const first = await page();
      expect(first.ids, path).toEqual(['d', 'c']);
      expect((await author.agent.delete('/api/posts/c')).status).toBe(204);
      expect(await page(first.nextCursor), path).toEqual({ ids: ['b', 'a'], nextCursor: null });

      for (const cursor of ['c', 'not-a-date_c', '2026-01-01T00:00:00.000Z_']) {
        const malformed = await author.agent.get(path).query({ cursor });
        expect(malformed.status, `${path} ${cursor}`).toBe(400);
      }
    }
  });

  describe('with an API key', () => {
    const deleteWithKey = (key: string, id: string) => request(app)
      .delete(`/api/posts/${id}`)
      .set('Authorization', `Bearer ${key}`);

    it('deletes a post the key created, for an unverified owner too, and keeps replies by others', async () => {
      const author = await signUp('delete-author');
      const other = await signUp('delete-other');
      const { key } = await createKey(author.agent);
      const postId = await createPostWithKey(key);
      const keptId = await createPostWithKey(key, '2');
      await other.agent.post(`/api/posts/${keptId}/like`);
      await other.agent.post(`/api/posts/${postId}/like`);
      const reply = await other.agent.post(`/api/posts/${postId}/reply`).send({ text: 'my answer' });
      const repost = await other.agent.post(`/api/posts/${postId}/repost`);
      await prisma.like.create({ data: { userId: author.id, postId: repost.body.post.id } });
      expect(await prisma.post.count()).toBe(4);
      expect(await prisma.like.count()).toBe(3);
      await prisma.user.update({ where: { id: author.id }, data: { emailVerifiedAt: null } });

      expect((await deleteWithKey(key, postId)).status).toBe(204);

      const { posts, likes } = await snapshot();
      expect(posts.map((post) => post.id).sort()).toEqual([keptId, reply.body.id].sort());
      expect(posts.find((post) => post.id === reply.body.id)).toMatchObject({
        text: 'my answer',
        replyToId: null,
      });
      expect(likes.map((like) => like.postId)).toEqual([keptId]);
    });

    it('lets another key of the owner delete the post and frees its external identity', async () => {
      const author = await signUp('delete-author');
      const first = await createKey(author.agent, 'first');
      const second = await createKey(author.agent, 'second');
      const postId = await createPostWithKey(first.key);
      expect((await postWithKey(first.key)).status).toBe(409);

      expect((await deleteWithKey(second.key, postId)).status).toBe(204);

      const again = await postWithKey(first.key);
      expect(again.status).toBe(201);
      expect(await prisma.post.findMany({ select: { id: true } })).toEqual([{ id: again.body.id }]);
    });

    it('refuses hand-written and foreign posts, and unknown or repost ids, without changing data', async () => {
      const author = await signUp('delete-author');
      const other = await signUp('delete-other');
      const { key } = await createKey(author.agent);
      const otherKey = await createKey(other.agent);
      const handWrittenId = await createPost(author.agent, 'written by hand');
      const syncedId = await createPostWithKey(key);
      const foreignId = await createPostWithKey(otherKey.key);
      await other.agent.post(`/api/posts/${handWrittenId}/like`);
      const repost = await author.agent.post(`/api/posts/${syncedId}/repost`);
      const before = await snapshot();
      expect(before.posts).toHaveLength(4);
      expect(before.likes).toHaveLength(1);

      const handWritten = await deleteWithKey(key, handWrittenId);
      expect(handWritten.status).toBe(403);
      expect(handWritten.body).toEqual({ error: 'an API key can only delete posts created through the API' });
      const foreign = await deleteWithKey(key, foreignId);
      expect(foreign.status).toBe(403);
      expect(foreign.body).toEqual({ error: 'you can only delete your own posts' });
      expect((await deleteWithKey(key, 'no-such-post')).status).toBe(404);
      expect((await deleteWithKey(key, repost.body.post.id)).status).toBe(404);

      expect(await snapshot()).toEqual(before);
    });

    it('rejects an invalid, expired or revoked key even with the owner\'s session', async () => {
      const author = await signUp('delete-author');
      const expired = await createKey(author.agent, 'expired');
      const revoked = await createKey(author.agent, 'revoked');
      const postId = await createPostWithKey(expired.key);
      await prisma.apiKey.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect((await author.agent.delete(`/api/apikeys/${revoked.id}`)).status).toBe(204);
      const before = await snapshot();
      expect(before.posts).toHaveLength(1);

      for (const key of ['not-a-real-key', expired.key, revoked.key]) {
        const res = await author.agent.delete(`/api/posts/${postId}`).set('Authorization', `Bearer ${key}`);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'invalid API key' });
      }
      expect(await snapshot()).toEqual(before);

      // The cookie alone would have been enough.
      expect((await author.agent.delete(`/api/posts/${postId}`)).status).toBe(204);
    });
  });
});

describe('PATCH /api/posts/:id', () => {
  const editWithKey = (key: string, id: string, body: object = { text: 'corrected note' }) => request(app)
    .patch(`/api/posts/${id}`)
    .set('Authorization', `Bearer ${key}`)
    .send(body);

  it('changes only the text and returns the post in the create shape', async () => {
    const author = await signUp('edit-author');
    const other = await signUp('edit-other');
    const first = await createKey(author.agent, 'first');
    const second = await createKey(author.agent, 'second');
    const created = await postWithKey(first.key);
    expect(created.status).toBe(201);
    const postId = created.body.id as string;
    await createPostWithKey(first.key, '2');
    expect((await other.agent.post(`/api/posts/${postId}/like`)).status).toBe(200);
    expect((await other.agent.post(`/api/posts/${postId}/reply`).send({ text: 'my answer' })).status).toBe(201);
    const repost = await other.agent.post(`/api/posts/${postId}/repost`);
    expect(repost.status).toBe(201);
    const before = await snapshot();

    const edited = await editWithKey(first.key, postId, {
      text: 'corrected note',
      source: 'elsewhere',
      externalId: '99',
      createdAt: '2020-01-01T00:00:00.000Z',
    });
    expect(edited.status).toBe(200);
    expect(edited.body).toEqual({ ...created.body, text: 'corrected note', likeCount: 1 });
    const withText = (text: string) => ({
      ...before,
      posts: before.posts.map((post) => (post.id === postId ? { ...post, text } : post)),
    });
    expect(await snapshot()).toEqual(withText('corrected note'));

    const timeline = await request(app).get('/api/timeline');
    expect(timeline.body.posts.find((post: { id: string }) => post.id === repost.body.post.id))
      .toMatchObject({ repostOf: { id: postId, text: 'corrected note' } });

    // Any key of the owner will do.
    expect((await editWithKey(second.key, postId, { text: 'again' })).status).toBe(200);
    expect(await snapshot()).toEqual(withText('again'));
  });

  it('refuses hand-written and foreign posts, and unknown or repost ids, without changing data', async () => {
    const author = await signUp('edit-author');
    const other = await signUp('edit-other');
    const { key } = await createKey(author.agent);
    const otherKey = await createKey(other.agent);
    const handWrittenId = await createPost(author.agent, 'written by hand');
    const syncedId = await createPostWithKey(key);
    const foreignId = await createPostWithKey(otherKey.key);
    const repost = await author.agent.post(`/api/posts/${syncedId}/repost`);
    expect(repost.status).toBe(201);
    const before = await snapshot();

    const handWritten = await editWithKey(key, handWrittenId);
    expect(handWritten.status).toBe(403);
    expect(handWritten.body).toEqual({ error: 'an API key can only edit posts created through the API' });
    const foreign = await editWithKey(key, foreignId);
    expect(foreign.status).toBe(403);
    expect(foreign.body).toEqual({ error: 'you can only edit your own posts' });
    for (const id of ['no-such-post', repost.body.post.id]) {
      const res = await editWithKey(key, id);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'post not found' });
    }

    expect(await snapshot()).toEqual(before);
  });

  it('rejects a missing, invalid, expired or revoked key even with the owner\'s session', async () => {
    const author = await signUp('edit-author');
    const expired = await createKey(author.agent, 'expired');
    const revoked = await createKey(author.agent, 'revoked');
    const postId = await createPostWithKey(expired.key);
    await prisma.apiKey.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await author.agent.delete(`/api/apikeys/${revoked.id}`)).status).toBe(204);
    const before = await snapshot();

    for (const key of [null, 'not-a-real-key', expired.key, revoked.key]) {
      const edit = author.agent.patch(`/api/posts/${postId}`);
      if (key) edit.set('Authorization', `Bearer ${key}`);
      const res = await edit.send({ text: 'corrected note' });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid API key' });
    }
    expect(await snapshot()).toEqual(before);
  });

  it('refuses the text that create refuses, with the same answer', async () => {
    const author = await signUp('edit-author');
    const { key } = await createKey(author.agent);
    const postId = await createPostWithKey(key);
    const before = await snapshot();

    const refused: [object, number][] = [
      [{}, 400],
      [{ text: ' \n ' }, 400],
      [{ text: 42 }, 400],
      [{ text: 'nul \0' }, 400],
      [{ text: 'half \ud83d' }, 400],
      [{ text: 'a'.repeat(1025) }, 422],
    ];
    for (const [body, status] of refused) {
      const create = await request(app)
        .post('/api/posts')
        .set('Authorization', `Bearer ${key}`)
        .send({ source: 'happynotes', externalId: '2', ...body });
      const edit = await editWithKey(key, postId, body);
      expect(edit.status).toBe(status);
      expect({ status: edit.status, body: edit.body }).toEqual({ status: create.status, body: create.body });
    }
    expect(await snapshot()).toEqual(before);
  });

  it('requires email activation', async () => {
    const author = await signUp('edit-author');
    const { key } = await createKey(author.agent);
    const postId = await createPostWithKey(key);
    await prisma.user.update({ where: { id: author.id }, data: { emailVerifiedAt: null } });
    const before = await snapshot();

    const res = await editWithKey(key, postId);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'email not verified' });
    expect(await snapshot()).toEqual(before);
  });

  it('works during the posting cooldown and does not start one', async () => {
    const previousCooldown = process.env.POST_COOLDOWN_SECONDS;
    const author = await signUp('edit-author');
    const { key } = await createKey(author.agent);
    const postId = await createPostWithKey(key);

    try {
      process.env.POST_COOLDOWN_SECONDS = '3600';
      expect((await postWithKey(key, '2')).body.error).toBe('posting cooldown');
      expect((await editWithKey(key, postId)).status).toBe(200);

      await prisma.user.update({
        where: { id: author.id },
        data: { emailVerifiedAt: new Date(Date.now() - 2 * 3600 * 1000) },
      });
      expect((await editWithKey(key, postId)).status).toBe(200);
      expect((await postWithKey(key, '2')).status).toBe(201);
    } finally {
      if (previousCooldown === undefined) delete process.env.POST_COOLDOWN_SECONDS;
      else process.env.POST_COOLDOWN_SECONDS = previousCooldown;
    }
  });
});
