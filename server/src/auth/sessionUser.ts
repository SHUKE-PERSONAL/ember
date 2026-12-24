import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../db.js';

export function openSession(req: Request, userId: string, sessionVersion: number) {
  req.session.userId = userId;
  req.session.sessionVersion = sessionVersion;
}

// Sets req.userId when the session was opened at the user's current
// sessionVersion; a password change or reset raises that version. Sessions
// without a stored version predate the field and count as version 0.
//
// An ended session is ignored, not cleared: a request that overlaps a password
// change can see the new version next to the old session, and saving a cleared
// session then would sign out the one that made the change.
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
