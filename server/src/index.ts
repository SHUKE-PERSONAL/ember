import { fileURLToPath } from 'node:url';
import { argv } from 'node:process';
import express, { type NextFunction, type Request, type Response } from 'express';
import session from 'express-session';
import { authRouter } from './auth/routes.js';
import { apiKeysRouter } from './auth/apiKeys.js';
import { createAuthLimits } from './auth/rateLimit.js';
import { loadSessionUser } from './auth/sessionUser.js';
import { assertMessageEncryptionKey } from './messages/crypto.js';
import { messagesRouter } from './messages/routes.js';
import { postsRouter } from './posts/routes.js';
import { usersRouter } from './users/routes.js';
import { rejectUnstorableText } from './util/rejectUnstorableText.js';

// The status and message for an error that Express or its JSON parser blames on
// the request, or null for any other error. `expose: false` marks a server fault
// that carries a 4xx status, such as a missing client build.
function requestError(err: unknown) {
  const { status, type, expose } = (err ?? {}) as {
    status?: unknown;
    type?: unknown;
    expose?: unknown;
  };
  if (typeof status !== 'number' || status < 400 || status > 499 || expose === false) return null;
  if (type === 'entity.parse.failed') return { status, message: 'invalid JSON' };
  if (status === 413) return { status, message: 'request too large' };
  return { status, message: 'invalid request' };
}

// Builds the fully-configured Express app without binding a port, so tests can
// drive it in-process with supertest. index.ts's tail composes this and listens.
export function createApp() {
  const app = express();
  app.locals.authLimits = createAuthLimits();

  // The production app sits behind nginx/Cloudflare. Trust the single local
  // proxy so express-session can recognize the browser's HTTPS scheme and set
  // its secure cookie even when the origin connection is plain HTTP.
  if (process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
  }

  app.use(express.json());

  const SESSION_SECRET = process.env.SESSION_SECRET;
  if (!SESSION_SECRET) {
    throw new Error('SESSION_SECRET is not set — copy server/.env.example to server/.env');
  }
  assertMessageEncryptionKey();

  app.use(
    session({
      secret: SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
      },
    }),
  );

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use('/api', rejectUnstorableText);
  app.use('/api', loadSessionUser);
  app.use('/api', authRouter);
  app.use('/api', apiKeysRouter);
  // postsRouter must run before the other globally session-gated routers so
  // Bearer-authenticated external posts can reach their API-key guard.
  app.use('/api', postsRouter);
  app.use('/api', messagesRouter);
  app.use('/api', usersRouter);

  if (process.env.NODE_ENV === 'production') {
    const clientDist = fileURLToPath(new URL('../../client/dist/', import.meta.url));
    const serveClient = express.static(clientDist);
    const isApiPath = (path: string) => path === '/api' || path.startsWith('/api/');

    app.use((req, res, next) => {
      if (isApiPath(req.path)) {
        next();
        return;
      }
      serveClient(req, res, next);
    });

    app.get('*', (req, res, next) => {
      if (isApiPath(req.path)) {
        next();
        return;
      }
      res.sendFile('index.html', { root: clientDist }, (err) => {
        if (err) next(err);
      });
    });
  }

  // Terminal error handler — answers invalid requests with their 4xx status and
  // turns unexpected errors into a 500 instead of a hung request. Must be
  // registered after the routes and production serving.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const invalid = requestError(err);
    if (invalid) {
      res.status(invalid.status).json({ error: invalid.message });
      return;
    }
    console.error('[ember] unhandled error', err);
    res.status(500).json({ error: 'internal server error' });
  });

  return app;
}

// Start the server only when run directly (tsx src/index.ts), not when imported
// by tests. ESM has no require.main; compare this module's path to argv[1].
if (argv[1] && fileURLToPath(import.meta.url) === argv[1]) {
  const PORT = Number(process.env.PORT ?? 3001);
  createApp().listen(PORT, () => {
    console.log(`[ember] server listening on http://localhost:${PORT}`);
  });
}
