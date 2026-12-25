import { Router, type Request, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { hashPassword, verifyPassword } from './password.js';
import { asyncHandler } from '../util/asyncHandler.js';
import { graphemeCount } from '../util/grapheme.js';
import { publicUser } from './publicUser.js';
import { requireApiKeyWhenPresented } from './apiKey.js';
import type { AuthLimits } from './rateLimit.js';
import { requireAuth } from './requireAuth.js';
import { openSession } from './sessionUser.js';
import { VALID_TOKEN_VALUE } from '../posts/tokens.js';
import { findUser, isTaken } from '../users/lookup.js';
import {
  ACTIVATION_TOKEN_TTL_MS,
  createVerificationToken,
  hashVerificationToken,
  PASSWORD_RESET_TTL_MINUTES,
} from './verification.js';
import {
  ActivationEmailUnavailableError,
  sendEmailChangeEmail,
  sendActivationEmail,
  sendPasswordResetEmail,
} from '../mail/index.js';

export const authRouter = Router();

const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_HANDLE_LENGTH = 30;
const MAX_DISPLAY_NAME_LENGTH = 50;
const MAX_BIO_LENGTH = 160;
const resendAtByUser = new Map<string, number>();

function authLimits(req: Request): AuthLimits {
  return req.app.locals.authLimits;
}

function tooManyRequests(res: Response, error: string, retryAfterSeconds: number) {
  return res.status(429).json({ error, retryAfterSeconds });
}

// req.ip follows the "trust proxy" setting. CF-Connecting-IP is not used: a
// caller who reaches the origin directly can forge it.
function clientAddress(req: Request) {
  return req.ip ?? '';
}

// Lowercased so that every spelling of an identifier shares one limit, and
// hashed so that a long one cannot make a large key.
function loginKey(req: Request, identifier: string) {
  return hashVerificationToken(JSON.stringify([clientAddress(req), identifier.toLowerCase()]));
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

// Handles use the @mention character set, which has no "@". Requiring one in
// every email keeps a login identifier from matching both columns.
function isValidHandle(handle: string) {
  return VALID_TOKEN_VALUE.test(handle) && [...handle].length <= MAX_HANDLE_LENGTH;
}

// Expects trimmed values, which are what gets stored.
function profileLengthError(displayName: string, bio: string) {
  if (graphemeCount(displayName) > MAX_DISPLAY_NAME_LENGTH) {
    return `displayName must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`;
  }
  if (graphemeCount(bio) > MAX_BIO_LENGTH) {
    return `bio must be at most ${MAX_BIO_LENGTH} characters`;
  }
  return null;
}

function appLink(path: string, token: string) {
  const appUrl = (process.env.APP_URL?.trim() || 'http://localhost:5173').replace(/\/+$/, '');
  return `${appUrl}${path}?token=${encodeURIComponent(token)}`;
}

function activationLink(token: string) {
  return appLink('/activate', token);
}

function emailChangeLink(token: string) {
  return appLink('/confirm-email-change', token);
}

function passwordResetLink(token: string) {
  return appLink('/reset-password', token);
}

async function issueActivationToken(userId: string) {
  const token = createVerificationToken();
  await prisma.$transaction([
    prisma.emailVerification.deleteMany({ where: { userId } }),
    prisma.emailVerification.create({
      data: {
        userId,
        tokenHash: hashVerificationToken(token),
        expiresAt: new Date(Date.now() + ACTIVATION_TOKEN_TTL_MS),
      },
    }),
  ]);
  return token;
}

async function issuePendingEmailChange(userId: string, pendingEmail: string) {
  const token = createVerificationToken();
  const tokenHash = hashVerificationToken(token);
  const pending = await prisma.$transaction(async (tx) => {
    await tx.pendingEmailChange.deleteMany({ where: { userId } });
    return tx.pendingEmailChange.create({
      data: {
        userId,
        pendingEmail,
        tokenHash,
        expiresAt: new Date(Date.now() + ACTIVATION_TOKEN_TTL_MS),
      },
    });
  });
  return { pending, token };
}

async function issuePasswordReset(userId: string) {
  const token = createVerificationToken();
  const data = {
    tokenHash: hashVerificationToken(token),
    expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000),
  };
  await prisma.passwordReset.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  return { token, tokenHash: data.tokenHash };
}

authRouter.post('/auth/register', asyncHandler(async (req: Request, res: Response) => {
  const retryAfterSeconds = authLimits(req).registrations.take(clientAddress(req));
  if (retryAfterSeconds > 0) {
    return tooManyRequests(res, 'too many registrations', retryAfterSeconds);
  }

  const { handle: rawHandle, displayName, email: rawEmail, password, bio } = req.body ?? {};
  if (!isNonEmptyString(rawHandle) || !isNonEmptyString(rawEmail) || !isNonEmptyString(password)) {
    return res.status(400).json({ error: 'handle, email, and password are required' });
  }
  const handle = rawHandle.trim();
  if (!isValidHandle(handle)) {
    return res.status(400).json({
      error: `handle must be 1-${MAX_HANDLE_LENGTH} characters: letters, numbers, "_" or "-"`,
    });
  }
  const email = rawEmail.trim();
  if (!email.includes('@')) {
    return res.status(400).json({ error: 'email must contain "@"' });
  }
  const trimmedName = typeof displayName === 'string' ? displayName.trim() : '';
  const trimmedBio = typeof bio === 'string' ? bio.trim() : '';
  const lengthError = profileLengthError(trimmedName, trimmedBio);
  if (lengthError) return res.status(400).json({ error: lengthError });
  if (await isTaken('handle', handle) || await isTaken('email', email)) {
    return res.status(409).json({ error: 'handle or email already in use' });
  }

  try {
    const { sessionVersion, ...user } = await prisma.user.create({
      data: {
        handle,
        displayName: trimmedName || handle,
        email,
        passwordHash: await hashPassword(password),
        bio: trimmedBio || null,
      },
      select: { ...publicUser, sessionVersion: true },
    });
    const token = await issueActivationToken(user.id);
    // Before the mail: if it fails, the signed-in user can still resend it.
    await openSession(req, user.id, sessionVersion);
    const emailDelivery = await sendActivationEmail(user.email, activationLink(token));
    return res.status(201).json({ ...user, emailDelivery });
  } catch (err) {
    if (err instanceof ActivationEmailUnavailableError) {
      return res.status(503).json({ error: 'activation email unavailable' });
    }
    // Unique constraint: a parallel request took the handle or email.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.status(409).json({ error: 'handle or email already in use' });
    }
    throw err;
  }
}));

authRouter.post('/auth/activate', asyncHandler(async (req: Request, res: Response) => {
  const { token } = req.body ?? {};
  if (!isNonEmptyString(token)) {
    return res.status(400).json({ error: 'token is required' });
  }

  const verification = await prisma.emailVerification.findUnique({
    where: { tokenHash: hashVerificationToken(token) },
    select: { id: true },
  });
  if (!verification) {
    return res.status(400).json({ error: 'invalid or expired activation token' });
  }

  const user = await prisma.$transaction(async (tx) => {
    const current = await tx.emailVerification.findUnique({
      where: { id: verification.id },
      include: { user: true },
    });
    if (!current || current.expiresAt.getTime() <= Date.now()) {
      if (current) await tx.emailVerification.delete({ where: { id: current.id } });
      return null;
    }

    const activated = await tx.user.update({
      where: { id: current.userId },
      data: { emailVerifiedAt: current.user.emailVerifiedAt ?? new Date() },
      select: publicUser,
    });
    await tx.emailVerification.delete({ where: { id: current.id } });
    return activated;
  });

  if (!user) return res.status(400).json({ error: 'invalid or expired activation token' });
  return res.json(user);
}));

authRouter.post('/auth/resend-activation', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.userId! },
    select: publicUser,
  });
  if (!user) {
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'not authenticated' });
  }
  if (user.emailVerifiedAt) return res.json({ ...user, emailDelivery: 'not-needed' });

  const now = Date.now();
  const lastSentAt = resendAtByUser.get(user.id);
  if (lastSentAt !== undefined && now - lastSentAt < RESEND_COOLDOWN_MS) {
    return res.status(429).json({
      error: 'activation resend throttled',
      retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - (now - lastSentAt)) / 1000),
    });
  }

  resendAtByUser.set(user.id, now);
  const token = await issueActivationToken(user.id);
  try {
    const emailDelivery = await sendActivationEmail(user.email, activationLink(token));
    return res.json({ ...user, emailDelivery });
  } catch (err) {
    if (err instanceof ActivationEmailUnavailableError) {
      resendAtByUser.delete(user.id);
      return res.status(503).json({ error: 'activation email unavailable' });
    }
    throw err;
  }
}));

authRouter.post('/auth/login', asyncHandler(async (req: Request, res: Response) => {
  const { identifier: rawIdentifier, password } = req.body ?? {};
  if (!isNonEmptyString(rawIdentifier) || !isNonEmptyString(password)) {
    return res.status(400).json({ error: 'identifier and password are required' });
  }
  const identifier = rawIdentifier.trim();

  // Count the attempt as a failure until the password proves correct.
  const { loginFailures } = authLimits(req);
  const key = loginKey(req, identifier);
  const retryAfterSeconds = loginFailures.take(key);
  if (retryAfterSeconds > 0) {
    return tooManyRequests(res, 'too many failed logins', retryAfterSeconds);
  }

  try {
    // Email first: accounts older than the handle rule may have another user's
    // email as their handle. Such a handle may also have outer spaces, so the
    // untrimmed identifier is tried last.
    const account = { ...publicUser, passwordHash: true, sessionVersion: true } as const;
    const user =
      (await findUser('email', identifier, account)) ??
      (await findUser('handle', identifier, account)) ??
      (await prisma.user.findUnique({ where: { handle: rawIdentifier }, select: account }));
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return res.status(401).json({ error: 'invalid credentials' });
    }

    loginFailures.clear(key);
    const { passwordHash: _passwordHash, sessionVersion, ...safe } = user;
    await openSession(req, user.id, sessionVersion);
    return res.json(safe);
  } catch (err) {
    loginFailures.release(key);
    throw err;
  }
}));

authRouter.post('/auth/change-password', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const { currentPassword, newPassword } = req.body ?? {};
  if (!isNonEmptyString(currentPassword) || !isNonEmptyString(newPassword)) {
    return res.status(400).json({ error: 'currentPassword and newPassword are required' });
  }

  const userId = req.userId!;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true },
  });
  if (!user) {
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'not authenticated' });
  }
  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    return res.status(401).json({ error: 'invalid current password' });
  }

  const { sessionVersion } = await prisma.user.update({
    where: { id: userId },
    data: { passwordHash: await hashPassword(newPassword), sessionVersion: { increment: 1 } },
    select: { sessionVersion: true },
  });
  await openSession(req, userId, sessionVersion);
  return res.status(204).end();
}));

authRouter.post('/auth/change-email', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const { currentPassword, newEmail: rawNewEmail } = req.body ?? {};
  if (!isNonEmptyString(currentPassword) || !isNonEmptyString(rawNewEmail)) {
    return res.status(400).json({ error: 'currentPassword and newEmail are required' });
  }
  const newEmail = rawNewEmail.trim();
  if (!newEmail.includes('@')) {
    return res.status(400).json({ error: 'newEmail must contain "@"' });
  }

  const userId = req.userId!;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, passwordHash: true },
  });
  if (!user) {
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'not authenticated' });
  }
  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    return res.status(401).json({ error: 'invalid current password' });
  }
  if (newEmail.toLowerCase() === user.email.toLowerCase()) {
    return res.status(400).json({ error: 'new email must be different' });
  }

  if (await isTaken('email', newEmail)) {
    return res.status(409).json({ error: 'email already in use' });
  }

  // Check before issuing a token, which would invalidate the link already sent.
  const { emailChanges } = authLimits(req);
  const retryAfterSeconds = emailChanges.take(userId);
  if (retryAfterSeconds > 0) {
    return tooManyRequests(res, 'too many email changes', retryAfterSeconds);
  }

  try {
    const { pending, token } = await issuePendingEmailChange(userId, newEmail);
    try {
      await sendEmailChangeEmail(newEmail, emailChangeLink(token));
    } catch (err) {
      if (err instanceof ActivationEmailUnavailableError) {
        // Delete only this request's row. A concurrent replacement may already
        // have installed a newer token for the same user.
        await prisma.pendingEmailChange.deleteMany({
          where: { id: pending.id, tokenHash: pending.tokenHash },
        });
      }
      throw err;
    }
  } catch (err) {
    emailChanges.release(userId);
    if (err instanceof ActivationEmailUnavailableError) {
      return res.status(503).json({ error: 'activation email unavailable' });
    }
    throw err;
  }

  return res.status(202).json({ status: 'pending' });
}));

authRouter.post('/auth/confirm-email-change', asyncHandler(async (req: Request, res: Response) => {
  const { token } = req.body ?? {};
  if (!isNonEmptyString(token)) {
    return res.status(400).json({ error: 'token is required' });
  }

  const pendingToken = await prisma.pendingEmailChange.findUnique({
    where: { tokenHash: hashVerificationToken(token) },
    select: { id: true },
  });
  if (!pendingToken) {
    return res.status(400).json({ error: 'invalid or expired email change token' });
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const pending = await tx.pendingEmailChange.findUnique({
        where: { id: pendingToken.id },
      });
      if (!pending || pending.expiresAt.getTime() <= Date.now()) {
        if (pending) {
          await tx.pendingEmailChange.deleteMany({
            where: { id: pending.id, tokenHash: pending.tokenHash },
          });
        }
        return { status: 'invalid' as const };
      }

      if (await isTaken('email', pending.pendingEmail, {
        exceptUserId: pending.userId,
        client: tx,
      })) {
        return { status: 'conflict' as const };
      }

      const consumed = await tx.pendingEmailChange.deleteMany({
        where: { id: pending.id, tokenHash: pending.tokenHash },
      });
      if (consumed.count !== 1) {
        return { status: 'invalid' as const };
      }

      const confirmed = await tx.user.update({
        where: { id: pending.userId },
        data: {
          email: pending.pendingEmail,
          emailVerifiedAt: new Date(),
        },
        select: publicUser,
      });
      // A reset link sent to the old address must not outlive the change.
      await tx.passwordReset.deleteMany({ where: { userId: pending.userId } });
      return { status: 'confirmed' as const, user: confirmed };
    });

    if (outcome.status === 'conflict') {
      return res.status(409).json({ error: 'email already in use' });
    }
    if (outcome.status === 'invalid') {
      return res.status(400).json({ error: 'invalid or expired email change token' });
    }
    return res.json(outcome.user);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.status(409).json({ error: 'email already in use' });
    }
    throw err;
  }
}));

authRouter.post('/auth/request-password-reset', asyncHandler(async (req: Request, res: Response) => {
  const { passwordResetRequests, passwordResetMails } = authLimits(req);
  const retryAfterSeconds = passwordResetRequests.take(clientAddress(req));
  if (retryAfterSeconds > 0) {
    return tooManyRequests(res, 'too many password reset requests', retryAfterSeconds);
  }

  const { email } = req.body ?? {};
  if (!isNonEmptyString(email)) {
    return res.status(400).json({ error: 'email is required' });
  }

  const user = await findUser('email', email.trim(), { id: true, email: true });
  // An unknown email and a repeated request get the same answer as a sent mail.
  // Check the wait before issuing a token, which would replace the link already sent.
  if (user && passwordResetMails.take(user.id) === 0) {
    try {
      const { token, tokenHash } = await issuePasswordReset(user.id);
      try {
        await sendPasswordResetEmail(user.email, passwordResetLink(token));
      } catch (err) {
        // Matching the hash spares a newer token from a concurrent request.
        await prisma.passwordReset.deleteMany({ where: { tokenHash } });
        throw err;
      }
    } catch (err) {
      passwordResetMails.release(user.id);
      if (err instanceof ActivationEmailUnavailableError) {
        return res.status(503).json({ error: 'password reset email unavailable' });
      }
      throw err;
    }
  }

  return res.status(202).json({ status: 'pending' });
}));

authRouter.post('/auth/reset-password', asyncHandler(async (req: Request, res: Response) => {
  const { token, newPassword } = req.body ?? {};
  if (!isNonEmptyString(token) || !isNonEmptyString(newPassword)) {
    return res.status(400).json({ error: 'token and newPassword are required' });
  }

  const tokenHash = hashVerificationToken(token);
  const unexpired = () => ({ tokenHash, expiresAt: { gt: new Date() } });
  const reset = await prisma.passwordReset.findFirst({
    where: unexpired(),
    select: { userId: true },
  });
  if (!reset) {
    return res.status(400).json({ error: 'invalid or expired password reset token' });
  }

  const passwordHash = await hashPassword(newPassword);
  const updated = await prisma.$transaction(async (tx) => {
    // Only one of several parallel requests can delete the row.
    const consumed = await tx.passwordReset.deleteMany({ where: unexpired() });
    if (consumed.count !== 1) return null;
    return tx.user.update({
      where: { id: reset.userId },
      data: { passwordHash, sessionVersion: { increment: 1 } },
      select: { ...publicUser, sessionVersion: true },
    });
  });
  if (!updated) {
    return res.status(400).json({ error: 'invalid or expired password reset token' });
  }

  const { sessionVersion, ...user } = updated;
  await openSession(req, user.id, sessionVersion);
  return res.json(user);
}));

authRouter.post('/auth/logout', (req: Request, res: Response) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.status(204).end();
  });
});

authRouter.get('/me', requireApiKeyWhenPresented, asyncHandler(async (req: Request, res: Response) => {
  const userId = req.apiKeyUserId;
  if (!userId) {
    return res.status(401).json({ error: 'invalid API key' });
  }

  const user = await prisma.user.findUnique({ where: { id: userId }, select: publicUser });
  if (!user) {
    return res.status(401).json({ error: 'invalid API key' });
  }
  return res.json(user);
}));

authRouter.get('/me', asyncHandler(async (req: Request, res: Response) => {
  const userId = req.userId;
  if (!userId) {
    return res.status(401).json({ error: 'not authenticated' });
  }

  const user = await prisma.user.findUnique({ where: { id: userId }, select: publicUser });
  if (!user) {
    // Session references a deleted user — clear it.
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'not authenticated' });
  }
  return res.json(user);
}));

// Session only: an API key cannot edit the profile.
authRouter.patch('/me', requireAuth, asyncHandler(async (req: Request, res: Response) => {
  const { displayName, bio } = req.body ?? {};
  if (displayName !== undefined && typeof displayName !== 'string') {
    return res.status(400).json({ error: 'displayName must be a string' });
  }
  if (bio !== undefined && bio !== null && typeof bio !== 'string') {
    return res.status(400).json({ error: 'bio must be a string or null' });
  }
  const trimmedName = displayName?.trim();
  const trimmedBio = bio?.trim();
  const lengthError = profileLengthError(trimmedName ?? '', trimmedBio ?? '');
  if (lengthError) return res.status(400).json({ error: lengthError });

  const userId = req.userId!;
  const current = await prisma.user.findUnique({ where: { id: userId }, select: { handle: true } });
  if (!current) {
    req.session.destroy(() => {});
    return res.status(401).json({ error: 'not authenticated' });
  }

  // Prisma leaves a column alone when its value is undefined.
  const user = await prisma.user.update({
    where: { id: userId },
    data: {
      displayName: displayName === undefined ? undefined : trimmedName || current.handle,
      bio: bio === undefined ? undefined : trimmedBio || null,
    },
    select: publicUser,
  });
  return res.json(user);
}));
