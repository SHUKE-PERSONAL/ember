import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../db.js';

// Signs the user in under a new session id. The request's earlier session is
// deleted, so a copy of its cookie is worth nothing.
export async function openSession(req: Request, userId: string, sessionVersion: number) {
  await new Promise<void>((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
  // regenerate has replaced req.session.
  req.session.userId = userId;
  req.session.sessionVersion = sessionVersion;
}

// Sets req.userId when the session was opened at the user's current
// sessionVersion; a password change or reset raises that version. Sessions
// without a stored version predate the field and count as version 0. An ended
// session is ignored and left to expire.
export function loadSessionUser(req: Request, _res: Response, next: NextFunction) {
  const { userId, sessionVersion = 0 } = req.session;
  if (!userId) {
    next();
    return;
  }
  prisma.user
    .findUnique({ where: { id: userId }, select: { sessionVersion: true } })
    .then((user) => {
      if (user?.sessionVersion === sessionVersion) req.userId = userId;
      next();
    })
    .catch(next);
}
