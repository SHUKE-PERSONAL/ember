import type { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

export const newestFirst: Prisma.PostOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

type Position = { id: string; createdAt: Date };

// A cursor is the position of the last returned row, not a reference to it, so
// paging continues even after that row has been deleted.
const encodeCursor = ({ id, createdAt }: Position) => `${createdAt.toISOString()}_${id}`;

function decodeCursor(cursor: string): Position | null {
  const [, timestamp, id] = cursor.match(/^([^_]+)_(.+)$/) ?? [];
  const createdAt = new Date(timestamp);
  return id && !Number.isNaN(createdAt.getTime()) ? { id, createdAt } : null;
}

// Reads `limit` and `cursor`. `after` selects the rows that follow the cursor
// in `newestFirst` order. Answers 400 and returns null for a malformed cursor.
export function parsePage(req: Request, res: Response) {
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_LIMIT)
    : DEFAULT_LIMIT;

  const { cursor } = req.query;
  if (typeof cursor !== 'string' || cursor.length === 0) return { limit, after: {} };
  const position = decodeCursor(cursor);
  if (!position) {
    res.status(400).json({ error: 'invalid cursor' });
    return null;
  }
  const { id, createdAt } = position;
  const after: Prisma.PostWhereInput = {
    OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
  };
  return { limit, after };
}

// `rows` must hold at least one row beyond the page when another page exists.
export function paginateRows<T extends Position>(rows: T[], limit: number) {
  return {
    rows: rows.slice(0, limit),
    nextCursor: rows.length > limit ? encodeCursor(rows[limit - 1]) : null,
  };
}
