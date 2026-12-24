// Sliding-window limiter held in memory: at most `max` recorded events per key
// in any `windowMs`. State is lost on restart and not shared between processes.
export class RateLimiter {
  // Each key's event times, oldest first. Keys are ordered by their newest
  // event, so the expired ones are at the front.
  private readonly events = new Map<string, number[]>();

  constructor(private readonly max: number, private readonly windowMs: number) {}

  get size() {
    return this.events.size;
  }

  // Records an event and returns 0, or returns the seconds to wait and records
  // nothing. Call it before any await, so parallel requests cannot all pass.
  take(key: string): number {
    const now = Date.now();
    this.removeExpired(now);

    const recent = (this.events.get(key) ?? []).filter((at) => at + this.windowMs > now);
    if (recent.length >= this.max) {
      return Math.ceil((recent[0] + this.windowMs - now) / 1000);
    }
    this.events.delete(key);
    this.events.set(key, [...recent, now]);
    return 0;
  }

  // Undoes the key's latest take. The key keeps its place in the order, so it
  // may be removed late, but at most one window late.
  release(key: string) {
    const events = this.events.get(key);
    events?.pop();
    if (events?.length === 0) this.events.delete(key);
  }

  clear(key: string) {
    this.events.delete(key);
  }

  private removeExpired(now: number) {
    for (const [key, events] of this.events) {
      if (events[events.length - 1] + this.windowMs > now) return;
      this.events.delete(key);
    }
  }
}

const MINUTE_MS = 60 * 1000;

export function createAuthLimits() {
  return {
    loginFailures: new RateLimiter(10, 15 * MINUTE_MS),
    registrations: new RateLimiter(10, 60 * MINUTE_MS),
    emailChanges: new RateLimiter(1, MINUTE_MS),
    passwordResetRequests: new RateLimiter(10, 60 * MINUTE_MS),
    passwordResetMails: new RateLimiter(1, MINUTE_MS),
  };
}

export type AuthLimits = ReturnType<typeof createAuthLimits>;
