import type { NextFunction, Request, Response } from 'express';

// PostgreSQL text cannot hold a NUL character or an unpaired surrogate, such as
// half of an emoji cut in two. With the `u` flag a complete pair does not match.
const UNSTORABLE = /\0|\p{Surrogate}/u;

// Refuses a request whose path, query or body holds text the database cannot
// store. Routes read only top-level strings of the query and body.
export function rejectUnstorableText(req: Request, res: Response, next: NextFunction): void {
  let path: string;
  try {
    path = decodeURIComponent(req.path);
  } catch {
    res.status(400).json({ error: 'invalid URL encoding' });
    return;
  }

  const values: unknown[] = [path, ...Object.values(req.query), ...Object.values(req.body ?? {})];
  if (values.some((value) => typeof value === 'string' && UNSTORABLE.test(value))) {
    res.status(400).json({ error: 'request contains invalid characters' });
    return;
  }
  next();
}
