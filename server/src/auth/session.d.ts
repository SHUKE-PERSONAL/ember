import 'express-session';

// What a session stores. Routes read req.userId instead, which is set only
// after the version has been checked against the user's.
declare module 'express-session' {
  interface SessionData {
    userId?: string;
    sessionVersion?: number;
  }
}

declare module 'express-serve-static-core' {
  interface Request {
    userId?: string;
  }
}
