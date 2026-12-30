import { Prisma } from '@prisma/client';
import { Router, type Request, type Response } from 'express';
import { prisma } from '../db.js';
import { asyncHandler } from '../util/asyncHandler.js';
import { requireApiKey, requireApiKeyWhenPresented } from '../auth/apiKey.js';
import { requireAuth } from '../auth/requireAuth.js';
import { publicAuthor } from '../auth/publicUser.js';
import { graphemeCount, MAX_GRAPHEMES } from '../util/grapheme.js';
import { newestFirst, paginateRows, parsePage } from './pagination.js';
import { normalizeTopicTag, postHasTopic } from './tokens.js';

export const postsRouter = Router();

const MAX_USER_RESULTS = 50;

// A repost is a pointer: its row embeds this narrow original shape, and all
// interaction state belongs to the original post.
const originalPostSelect = {
  id: true,
  text: true,
  source: true,
  externalId: true,
  replyToId: true,
  replyTo: { select: { id: true, author: { select: publicAuthor } } },
  repostOfId: true,
  createdAt: true,
  author: { select: publicAuthor },
} as const;

const replyOrderBy: Prisma.PostOrderByWithRelationInput[] = [
  { createdAt: 'asc' },
  { id: 'asc' },
];

const interactionSelect = (viewerId: string | null) => ({
  _count: { select: { likes: true } },
  ...(viewerId ? {
    likes: {
      where: { userId: viewerId },
      select: { userId: true },
    },
    reposts: {
      where: { authorId: viewerId },
      select: { id: true },
    },
  } : {}),
} as const);

// Shape returned for a timeline/created post. Text is always returned in full;
// the 140-grapheme fold is a client display concern.
export const postSelect = (viewerId: string | null) => ({
  ...originalPostSelect,
  ...interactionSelect(viewerId),
  repostOf: { select: { ...originalPostSelect, ...interactionSelect(viewerId) } },
} as const);

const detailSelect = (viewerId: string | null) => ({
  ...postSelect(viewerId),
  replies: {
    orderBy: replyOrderBy,
    select: postSelect(viewerId),
  },
} as const);

type PostRow = Prisma.PostGetPayload<{ select: ReturnType<typeof postSelect> }>;
type DetailRow = Prisma.PostGetPayload<{ select: ReturnType<typeof detailSelect> }>;

type InteractionRow = Pick<PostRow, '_count' | 'likes' | 'reposts'>;

function splitInteraction<T extends InteractionRow>(row: T) {
  const { _count, likes = [], reposts = [], ...fields } = row;
  return {
    fields,
    state: {
      likeCount: _count.likes,
      liked: likes.length > 0,
      reposted: reposts.length > 0,
    },
  };
}

export function serializePost(post: PostRow) {
  const { fields, state } = splitInteraction(post);
  const original = post.repostOf ? splitInteraction(post.repostOf) : null;
  return {
    ...fields,
    repostOf: original?.fields ?? null,
    ...(original?.state ?? state),
  };
}

// Resolves a repost id to its original post id, and any other post id to itself.
async function findOriginalId(id: string) {
  const post = await prisma.post.findUnique({
    where: { id },
    select: { id: true, repostOfId: true },
  });
  return post ? post.repostOfId ?? post.id : null;
}

export function parsePostText(req: Request, res: Response) {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    res.status(400).json({ error: 'text is required' });
    return null;
  }
  if (graphemeCount(text) > MAX_GRAPHEMES) {
    res.status(422).json({ error: `text exceeds the ${MAX_GRAPHEMES}-character limit` });
    return null;
  }
  return text;
}

function postingCooldownSeconds() {
  const raw = process.env.POST_COOLDOWN_SECONDS?.trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

// Returns when the user activated their email, or answers the request with a
// refusal and returns null.
async function requireVerifiedEmail(userId: string, res: Response) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { emailVerifiedAt: true },
  });
  if (!user) {
    res.status(401).json({ error: 'not authenticated' });
    return null;
  }
  if (!user.emailVerifiedAt) {
    res.status(403).json({ error: 'email not verified' });
    return null;
  }
  return user.emailVerifiedAt;
}

export async function assertPostingAllowed(userId: string, res: Response) {
  const emailVerifiedAt = await requireVerifiedEmail(userId, res);
  if (!emailVerifiedAt) return false;

  const cooldown = postingCooldownSeconds();
  const elapsed = Math.max(0, Math.floor((Date.now() - emailVerifiedAt.getTime()) / 1000));
  const retryAfterSeconds = Math.max(0, cooldown - elapsed);
  if (retryAfterSeconds > 0) {
    res.status(403).json({ error: 'posting cooldown', retryAfterSeconds });
    return false;
  }
  return true;
}

function parseExternalIdentity(req: Request, res: Response) {
  const { source, externalId } = req.body ?? {};
  if (typeof source !== 'string' || source.trim().length === 0) {
    res.status(400).json({ error: 'source is required' });
    return null;
  }
  if (typeof externalId !== 'string' || externalId.trim().length === 0) {
    res.status(400).json({ error: 'externalId is required' });
    return null;
  }
  return { source: source.trim(), externalId: externalId.trim() };
}

postsRouter.post('/posts', requireApiKeyWhenPresented, asyncHandler(async (req: Request, res: Response) => {
  const userId = req.apiKeyUserId!;
  if (!(await assertPostingAllowed(userId, res))) return;
  const text = parsePostText(req, res);
  if (text === null) return;
  const externalIdentity = parseExternalIdentity(req, res);
  if (externalIdentity === null) return;

  try {
    const post = await prisma.post.create({
      data: { authorId: userId, text, ...externalIdentity },
      select: postSelect(userId),
    });
    return res.status(201).json(serializePost(post));
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.status(409).json({ error: 'source and externalId already exist' });
    }
    throw err;
  }
}));

postsRouter.post('/posts', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  if (!(await assertPostingAllowed(req.userId!, res))) return;
  const text = parsePostText(req, res);
  if (text === null) return;

  const post = await prisma.post.create({
    data: { authorId: req.userId!, text },
    select: postSelect(req.userId!),
  });
  return res.status(201).json(serializePost(post));
}));

postsRouter.get('/topics/:tag/posts', asyncHandler(async (req: Request, res: Response) => {
  const tag = normalizeTopicTag(req.params.tag);
  if (!tag) return res.status(400).json({ error: 'invalid topic' });
  const pageRequest = parsePage(req, res);
  if (!pageRequest) return;
  const viewerId = req.userId ?? null;

  const rows = await prisma.post.findMany({
    where: { text: { contains: `#${tag}`, mode: 'insensitive' }, AND: pageRequest.after },
    orderBy: newestFirst,
    select: postSelect(viewerId),
  });
  const matchingRows = rows.filter((post) => postHasTopic(post.text, tag));
  const page = paginateRows(matchingRows, pageRequest.limit);

  return res.json({
    posts: page.rows.map(serializePost),
    nextCursor: page.nextCursor,
  });
}));

// Prisma passes `contains` to LIKE unescaped, so "%", "_" and "\" in the value
// would act as pattern syntax.
const containsLiterally = (value: string) => ({
  contains: value.replace(/[\\%_]/g, '\\$&'),
  mode: 'insensitive',
} as const);

postsRouter.get('/search', asyncHandler(async (req: Request, res: Response) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query) return res.json({ posts: [], users: [], nextCursor: null });
  const pageRequest = parsePage(req, res);
  if (!pageRequest) return;
  const { limit, after } = pageRequest;
  const viewerId = req.userId ?? null;
  const matchesQuery = containsLiterally(query);
  // Handles are shown with an "@" that is not part of them.
  const peopleQuery = query.replace(/^@/, '');
  const matchesPeopleQuery = containsLiterally(peopleQuery);

  const [rows, users] = await Promise.all([
    prisma.post.findMany({
      where: {
        OR: [
          { text: matchesQuery },
          { author: { handle: matchesQuery } },
          { author: { displayName: matchesQuery } },
        ],
        AND: after,
      },
      orderBy: newestFirst,
      take: limit + 1,
      select: postSelect(viewerId),
    }),
    // An empty value would match everyone.
    peopleQuery ? prisma.user.findMany({
      where: {
        OR: [
          { handle: matchesPeopleQuery },
          { displayName: matchesPeopleQuery },
        ],
      },
      orderBy: [{ handle: 'asc' }],
      take: MAX_USER_RESULTS,
      select: publicAuthor,
    }) : [],
  ]);

  const page = paginateRows(rows, limit);
  return res.json({ posts: page.rows.map(serializePost), users, nextCursor: page.nextCursor });
}));

postsRouter.get('/posts/:id', asyncHandler(async (req: Request, res: Response) => {
  const viewerId = req.userId ?? null;
  const postId = await findOriginalId(req.params.id);
  const post = postId && await prisma.post.findUnique({
    where: { id: postId },
    select: detailSelect(viewerId),
  });
  if (!post) return res.status(404).json({ error: 'post not found' });

  const detail = post as DetailRow;
  return res.json({
    post: serializePost(detail),
    replies: detail.replies.map(serializePost),
  });
}));

// Locks a post until the transaction ends and returns why the user may not
// change it, or null if they may. `apiPostsOnly` refuses a post without a
// source, which only the API-key create route sets.
async function lockOwnPost(
  tx: Prisma.TransactionClient,
  id: string,
  userId: string,
  { action, apiPostsOnly }: { action: 'delete' | 'edit'; apiPostsOnly: boolean },
) {
  await tx.$queryRaw`SELECT "id" FROM "Post" WHERE "id" = ${id} FOR UPDATE`;
  const post = await tx.post.findUnique({
    where: { id },
    select: { authorId: true, repostOfId: true, source: true },
  });
  if (!post || post.repostOfId) return { status: 404, error: 'post not found' };
  if (post.authorId !== userId) {
    return { status: 403, error: `you can only ${action} your own posts` };
  }
  if (apiPostsOnly && post.source === null) {
    return { status: 403, error: `an API key can only ${action} posts created through the API` };
  }
  return null;
}

// Deletes a post with its likes, its reposts and their likes.
async function deletePost(
  id: string,
  userId: string,
  res: Response,
  { apiPostsOnly }: { apiPostsOnly: boolean },
) {
  const refusal = await prisma.$transaction(async (tx) => {
    // The lock holds off new likes, replies and reposts of this post until the
    // delete commits. A repost slipping in between would outlive the original
    // as an empty post, because repostOfId is ON DELETE SET NULL.
    const refused = await lockOwnPost(tx, id, userId, { action: 'delete', apiPostsOnly });
    if (refused) return refused;

    await tx.like.deleteMany({ where: { post: { OR: [{ id }, { repostOfId: id }] } } });
    await tx.post.deleteMany({ where: { repostOfId: id } });
    await tx.post.delete({ where: { id } });
    return null;
  });

  if (refusal) return res.status(refusal.status).json({ error: refusal.error });
  return res.status(204).end();
}

// A leaked key must not be able to erase what its owner wrote by hand.
postsRouter.delete('/posts/:id', requireApiKeyWhenPresented, asyncHandler((req: Request, res: Response) => (
  deletePost(req.params.id, req.apiKeyUserId!, res, { apiPostsOnly: true })
)));

postsRouter.delete('/posts/:id', requireAuth, asyncHandler((req: Request, res: Response) => (
  deletePost(req.params.id, req.userId!, res, { apiPostsOnly: false })
)));

// Changes the text only. For API keys alone: a session cookie does not count.
postsRouter.patch('/posts/:id', requireApiKey, asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const userId = req.apiKeyUserId!;
  if (!(await requireVerifiedEmail(userId, res))) return;
  const text = parsePostText(req, res);
  if (text === null) return;

  const result = await prisma.$transaction(async (tx) => {
    const refusal = await lockOwnPost(tx, id, userId, { action: 'edit', apiPostsOnly: true });
    if (refusal) return { refusal };
    return { post: await tx.post.update({ where: { id }, data: { text }, select: postSelect(userId) }) };
  });

  if (result.refusal) return res.status(result.refusal.status).json({ error: result.refusal.error });
  return res.json(serializePost(result.post));
}));

postsRouter.post('/posts/:id/reply', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  if (!(await assertPostingAllowed(req.userId!, res))) return;
  const text = parsePostText(req, res);
  if (text === null) return;

  const parentId = await findOriginalId(req.params.id);
  if (!parentId) return res.status(404).json({ error: 'post not found' });

  const reply = await prisma.post.create({
    data: {
      authorId: req.userId!,
      text,
      replyToId: parentId,
    },
    select: postSelect(req.userId!),
  });
  return res.status(201).json(serializePost(reply));
}));

postsRouter.post('/posts/:id/like', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const postId = await findOriginalId(req.params.id);
  if (!postId) return res.status(404).json({ error: 'post not found' });

  await prisma.like.upsert({
    where: {
      userId_postId: {
        userId: req.userId!,
        postId,
      },
    },
    create: { userId: req.userId!, postId },
    update: {},
  });

  const likeCount = await prisma.like.count({ where: { postId } });
  return res.json({ liked: true, likeCount });
}));

postsRouter.delete('/posts/:id/like', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const postId = await findOriginalId(req.params.id);
  if (!postId) return res.status(404).json({ error: 'post not found' });

  await prisma.like.deleteMany({
    where: { userId: req.userId!, postId },
  });
  const likeCount = await prisma.like.count({ where: { postId } });
  return res.json({ liked: false, likeCount });
}));

postsRouter.post('/posts/:id/repost', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  if (!(await assertPostingAllowed(req.userId!, res))) return;
  const originalId = await findOriginalId(req.params.id);
  if (!originalId) return res.status(404).json({ error: 'post not found' });

  const repost = await prisma.post.upsert({
    where: {
      authorId_repostOfId: {
        authorId: req.userId!,
        repostOfId: originalId,
      },
    },
    create: {
      authorId: req.userId!,
      text: '',
      repostOfId: originalId,
    },
    update: {},
    select: postSelect(req.userId!),
  });
  return res.status(201).json({ reposted: true, post: serializePost(repost) });
}));

postsRouter.delete('/posts/:id/repost', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const originalId = await findOriginalId(req.params.id);
  if (!originalId) return res.status(404).json({ error: 'post not found' });

  const reposts = await prisma.post.findMany({
    where: { authorId: req.userId!, repostOfId: originalId },
    select: { id: true },
  });
  if (reposts.length > 0) {
    const repostIds = reposts.map((repost) => repost.id);
    await prisma.$transaction(async (tx) => {
      // New likes land on the original, but a like stored on the repost row
      // itself would block its deletion. Likes on the original are unaffected.
      await tx.like.deleteMany({ where: { postId: { in: repostIds } } });
      await tx.post.deleteMany({ where: { id: { in: repostIds } } });
    });
  }
  return res.json({ reposted: false });
}));

// Signed-in users get their own and followed authors' posts, or every post with
// `scope=everyone`. Visitors get every post either way.
postsRouter.get('/timeline', asyncHandler(async (req: Request, res: Response) => {
  const userId = req.userId ?? null;

  const { scope } = req.query;
  if (scope !== undefined && scope !== 'everyone') {
    return res.status(400).json({ error: 'invalid scope' });
  }

  const pageRequest = parsePage(req, res);
  if (!pageRequest) return;
  const { limit, after } = pageRequest;

  const authorIds = userId && scope !== 'everyone'
    ? [
      userId,
      ...(await prisma.follow.findMany({
        where: { followerId: userId },
        select: { followingId: true },
      })).map((f) => f.followingId),
    ]
    : null;

  // Fetch one extra to detect whether another page exists.
  const rows = await prisma.post.findMany({
    where: { ...(authorIds ? { authorId: { in: authorIds } } : {}), AND: after },
    orderBy: newestFirst,
    take: limit + 1,
    select: postSelect(userId),
  });

  const page = paginateRows(rows, limit);
  return res.json({ posts: page.rows.map(serializePost), nextCursor: page.nextCursor });
}));
