import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { prisma } from '../db.js';
import { verifyPassword } from './password.js';
import { hashVerificationToken } from './verification.js';

export interface ApiKeyContext {
  id: string;
  userId: string;
  name: string;
  scopes: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    apiKey?: ApiKeyContext;
    apiKeyUserId?: string;
  }
}

function unauthorized(res: Response) {
  res.status(401).json({ error: 'invalid API key' });
}

function bearerToken(req: Request) {
  const header = req.get('authorization')?.trim();
  if (!header) return null;

  const parts = header.split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || !parts[1]) return null;
  return parts[1];
}

const apiKeyAuthSelect = {
  id: true,
  userId: true,
  keyHash: true,
  keyLookup: true,
  name: true,
  scopes: true,
} as const;

export const requireApiKey: RequestHandler = (req, res, next: NextFunction) => {
  const token = bearerToken(req);
  if (!token) {
    unauthorized(res);
    return;
  }

  const keyLookup = hashVerificationToken(token);
  void prisma.apiKey
    .findFirst({
      where: {
        keyLookup,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: apiKeyAuthSelect,
    })
    .then(async (indexedKey) => {
      let matchedKey = indexedKey;
      if (!matchedKey) {
        const legacyKeys = await prisma.apiKey.findMany({
          where: {
            keyLookup: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: apiKeyAuthSelect,
        });

        for (const key of legacyKeys) {
          if (await verifyPassword(token, key.keyHash)) {
            matchedKey = key;
            await prisma.apiKey.update({
              where: { id: key.id },
              data: { keyLookup },
            });
            break;
          }
        }
      }

      if (!matchedKey) {
        unauthorized(res);
        return;
      }

      req.apiKey = {
        id: matchedKey.id,
        userId: matchedKey.userId,
        name: matchedKey.name,
        scopes: matchedKey.scopes,
      };
      req.apiKeyUserId = matchedKey.userId;
      await prisma.apiKey.update({
        where: { id: matchedKey.id },
        data: { lastUsedAt: new Date() },
      });
      next();
    })
    .catch(next);
};

export function requireApiKeyWhenPresented(req: Request, res: Response, next: NextFunction) {
  if (!req.get('authorization')) {
    next('route');
    return;
  }
  requireApiKey(req, res, next);
}
