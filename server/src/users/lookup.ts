import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';

type Column = 'handle' | 'email';

// `equals` with this mode would treat "_" and "%" in the value as wildcards.
function ignoringCase(column: Column, value: string): Prisma.UserWhereInput {
  return { [column]: { in: [value], mode: 'insensitive' } };
}

// Finds the account a request means by a handle or email. Accounts that differ
// only in case can exist, so an exact match wins, and an inexact one counts
// only when it is the only one.
export async function findUser<S extends Prisma.UserSelect>(
  column: Column,
  value: string,
  select: S,
): Promise<Prisma.UserGetPayload<{ select: S }> | null> {
  const exact = await prisma.user.findUnique({
    where: column === 'handle' ? { handle: value } : { email: value },
    select,
  });
  if (exact) return exact as Prisma.UserGetPayload<{ select: S }>;

  const matches = await prisma.user.findMany({
    where: ignoringCase(column, value),
    select,
    take: 2,
  });
  return matches.length === 1 ? matches[0] as Prisma.UserGetPayload<{ select: S }> : null;
}

// No index enforces this, so two simultaneous writes can still both pass.
export async function isTaken(
  column: Column,
  value: string,
  { exceptUserId, client = prisma }: {
    exceptUserId?: string;
    client?: Prisma.TransactionClient;
  } = {},
) {
  const owner = await client.user.findFirst({
    where: { ...ignoringCase(column, value), id: { not: exceptUserId } },
    select: { id: true },
  });
  return owner !== null;
}
