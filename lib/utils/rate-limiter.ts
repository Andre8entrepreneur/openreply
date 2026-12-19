/**
 * Rate Limiter
 *
 * Redis-based rate limiter for Instagram private replies.
 *
 * The cap matches Meta's documented limit for this exact call: 750 private
 * replies per hour per Instagram professional account, for comments on posts
 * and reels. Exceeding it risks 429s and app-level restrictions, so the worker
 * requeues rather than pushing through.
 * https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
 *
 * Note this is a hard ceiling with no headroom. If Meta throttles before the
 * documented limit, or other calls on the same account share the bucket, lower
 * this value.
 */

import Redis from "ioredis";

const RATE_LIMIT_MAX = 750; // private replies per hour, per Meta's documented cap
const RATE_LIMIT_WINDOW = 3600; // 1 hour in seconds
const REQUEUE_DELAY_MS = 30 * 60 * 1000; // 30 minutes
const MAX_REQUEUE_ATTEMPTS = 3;

const DAILY_RATE_LIMIT_WINDOW = 86400; // 24 hours in seconds

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // required by BullMQ
    });
  }
  return redis;
}

export interface RateLimitResult {
  allowed: boolean;
  currentCount: number;
  remainingDMs: number;
  shouldRequeue: boolean;
  requeueDelayMs: number;
  shouldSkip: boolean;
  reserved: boolean;
}

const RESERVE_DM_SLOT_SCRIPT = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

if current >= max then
  return {0, current, 0}
end

local next_count = redis.call("INCR", KEYS[1])
if next_count == 1 then
  redis.call("EXPIRE", KEYS[1], ttl)
end

return {1, next_count, max - next_count}
`;

function toScriptNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number.parseInt(value, 10);
  return 0;
}

function blockedResult(
  count: number,
  requeueAttempt: number
): RateLimitResult {
  if (requeueAttempt >= MAX_REQUEUE_ATTEMPTS) {
    return {
      allowed: false,
      currentCount: count,
      remainingDMs: 0,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: true,
      reserved: false,
    };
  }

  return {
    allowed: false,
    currentCount: count,
    remainingDMs: 0,
    shouldRequeue: true,
    requeueDelayMs: REQUEUE_DELAY_MS,
    shouldSkip: false,
    reserved: false,
  };
}

/**
 * Check if an Instagram account is within its DM rate limit.
 *
 * Uses a Redis counter with a 1-hour TTL per account.
 * Key pattern: `rate:dm:{instagramAccountId}`
 *
 * @param instagramAccountId - The Instagram account ID to check
 * @param requeueAttempt - How many times this job has been requeued (0 = first attempt)
 * @returns Rate limit result with action recommendations
 */
export async function checkRateLimit(
  instagramAccountId: string,
  requeueAttempt: number = 0,
  hourlyMax: number = RATE_LIMIT_MAX
): Promise<RateLimitResult> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;

  const currentCount = await client.get(key);
  const count = currentCount ? parseInt(currentCount, 10) : 0;

  if (count >= hourlyMax) {
    // Over the limit
    if (requeueAttempt >= MAX_REQUEUE_ATTEMPTS) {
      // Exceeded max requeue attempts — skip this DM
      return {
        allowed: false,
        currentCount: count,
        remainingDMs: 0,
        shouldRequeue: false,
        requeueDelayMs: 0,
        shouldSkip: true,
        reserved: false,
      };
    }

    return {
      allowed: false,
      currentCount: count,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: REQUEUE_DELAY_MS,
      shouldSkip: false,
      reserved: false,
    };
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: hourlyMax - count,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: false,
  };
}

/**
 * Atomically reserve a DM send slot for an Instagram account.
 * This is the worker-safe path; it prevents concurrent jobs from all passing
 * the rate-limit check before any of them increments the Redis counter.
 *
 * hourlyMax defaults to Meta's documented 750/hour cap. Pass an account's own
 * (user-configured) hourlyDmLimit to throttle more conservatively than that —
 * never pass anything above RATE_LIMIT_MAX, since Meta will reject sends past
 * its own cap regardless of what this allows.
 */
export async function reserveDMSlot(
  instagramAccountId: string,
  requeueAttempt: number = 0,
  hourlyMax: number = RATE_LIMIT_MAX
): Promise<RateLimitResult> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;

  const result = await client.eval(
    RESERVE_DM_SLOT_SCRIPT,
    1,
    key,
    hourlyMax,
    RATE_LIMIT_WINDOW
  );
  const values = Array.isArray(result) ? result : [];
  const allowedFlag = toScriptNumber(values[0]);
  const count = toScriptNumber(values[1]);
  const remaining = toScriptNumber(values[2]);

  if (allowedFlag !== 1) {
    return blockedResult(count, requeueAttempt);
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: remaining,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  };
}

/**
 * Release a DM slot previously taken by reserveDMSlot.
 *
 * reserveDMSlot increments the hourly counter before the send, so concurrent
 * jobs can't all pass the check at once. When that send then fails (closed
 * messaging window, expired token, rejected reply) the reserved slot is never
 * used and must be handed back. Otherwise a comment that never delivers a DM
 * still burns one slot per attempt, and BullMQ's retries burn several. On a
 * post with many failing sends the counter inflates past the real number of
 * DMs and legitimate replies get skipped as rate-limited until the TTL expires.
 *
 * DECR is atomic and preserves the key's TTL, so the hourly window still resets
 * when it originally would. A missing key (the window already rolled over)
 * would decrement to -1 with no expiry, so that case is clamped back to zero.
 */
export async function releaseDMSlot(
  instagramAccountId: string
): Promise<number> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  const next = await client.decr(key);
  if (next < 0) {
    await client.del(key);
    return 0;
  }
  return next;
}

/**
 * Backwards-compatible helper for tests and admin scripts.
 * Prefer reserveDMSlot in workers.
 */
export async function incrementDMCounter(
  instagramAccountId: string
): Promise<number> {
  const result = await reserveDMSlot(instagramAccountId, MAX_REQUEUE_ATTEMPTS);
  return result.currentCount;
}

/**
 * Get the current DM count for an Instagram account.
 */
export async function getCurrentDMCount(
  instagramAccountId: string
): Promise<number> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  const count = await client.get(key);
  return count ? parseInt(count, 10) : 0;
}

/**
 * Reset the rate limiter for an account (useful for testing).
 */
export async function resetRateLimit(
  instagramAccountId: string
): Promise<void> {
  const client = getRedis();
  const key = `rate:dm:${instagramAccountId}`;
  await client.del(key);
}

export interface DailyLimitResult {
  allowed: boolean;
  currentCount: number;
  remainingDMs: number | null; // null when dailyMax is null (no cap set)
  reserved: boolean;
}

const RESERVE_DAILY_SLOT_SCRIPT = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local max = tonumber(ARGV[1]) -- -1 means uncapped
local ttl = tonumber(ARGV[2])

if max >= 0 and current >= max then
  return {0, current}
end

local next_count = redis.call("INCR", KEYS[1])
if next_count == 1 then
  redis.call("EXPIRE", KEYS[1], ttl)
end

return {1, next_count}
`;

function dailyKey(instagramAccountId: string): string {
  return `rate:dm:daily:${instagramAccountId}`;
}

/**
 * Atomically reserve a slot against an account's user-configured daily cap.
 *
 * Unlike the hourly bucket (which mirrors a cap Meta itself enforces), this
 * one only exists because a self-hoster set it — so a null dailyMax means "no
 * cap" rather than "unset". The counter still increments even with no cap, so
 * the dashboard can show how many DMs went out in the last 24h regardless of
 * whether a limit is configured.
 *
 * The window is a rolling 24h TTL (same pattern as the hourly bucket), not a
 * calendar-day reset — it's about capping sustained send velocity, not
 * matching a wall-clock midnight.
 */
export async function reserveDailyDMSlot(
  instagramAccountId: string,
  dailyMax: number | null
): Promise<DailyLimitResult> {
  const client = getRedis();
  const key = dailyKey(instagramAccountId);
  const max = dailyMax ?? -1;

  const result = await client.eval(
    RESERVE_DAILY_SLOT_SCRIPT,
    1,
    key,
    max,
    DAILY_RATE_LIMIT_WINDOW
  );
  const values = Array.isArray(result) ? result : [];
  const allowedFlag = toScriptNumber(values[0]);
  const count = toScriptNumber(values[1]);

  if (allowedFlag !== 1) {
    return { allowed: false, currentCount: count, remainingDMs: 0, reserved: false };
  }

  return {
    allowed: true,
    currentCount: count,
    remainingDMs: dailyMax === null ? null : dailyMax - count,
    reserved: true,
  };
}

/**
 * Release a daily slot previously taken by reserveDailyDMSlot, mirroring
 * releaseDMSlot's clamp-at-zero behavior for the same reasons (a send that
 * never went out must not permanently inflate the day's count).
 */
export async function releaseDailyDMSlot(
  instagramAccountId: string
): Promise<number> {
  const client = getRedis();
  const key = dailyKey(instagramAccountId);
  const next = await client.decr(key);
  if (next < 0) {
    await client.del(key);
    return 0;
  }
  return next;
}

/**
 * Get the current rolling-24h DM count for an Instagram account, for display.
 */
export async function getCurrentDailyDMCount(
  instagramAccountId: string
): Promise<number> {
  const client = getRedis();
  const count = await client.get(dailyKey(instagramAccountId));
  return count ? parseInt(count, 10) : 0;
}

const PUBLIC_REPLY_SLICES = 6; // ten-minute slices of a clock hour
const PUBLIC_REPLY_SLICE_MS = 3_600_000 / PUBLIC_REPLY_SLICES;

/**
 * Take one of the account's public comment replies for this hour, or return
 * false when they are used up.
 *
 * The hourly allowance is dealt out in ten-minute slices (30/hour = 5 every ten
 * minutes). With one hourly bucket, a busy post would use all of it in the
 * first minutes and then go silent until the next hour.
 */
export async function reservePublicReplySlot(
  instagramAccountId: string,
  hourlyMax: number | null | undefined,
  now: number = Date.now()
): Promise<boolean> {
  if (hourlyMax === null || hourlyMax === undefined) return true;

  const slice = Math.floor(now / PUBLIC_REPLY_SLICE_MS);
  const inHour = slice % PUBLIC_REPLY_SLICES;
  // Cumulative rounding, so the six slices always add up to exactly hourlyMax.
  const allowance =
    Math.floor((hourlyMax * (inHour + 1)) / PUBLIC_REPLY_SLICES) -
    Math.floor((hourlyMax * inHour) / PUBLIC_REPLY_SLICES);
  if (allowance <= 0) return false;

  const client = getRedis();
  const key = `rate:public:${instagramAccountId}:${slice}`;
  const count = await client.incr(key);
  if (count === 1)
    await client.expire(key, (2 * PUBLIC_REPLY_SLICE_MS) / 1000);
  return count <= allowance;
}

const CATCH_UP_WINDOW_MS = 24 * 3_600_000;

// The key holds when the account's next free catch-up slot starts. Reserving is
// one atomic step, so two catch-ups started together never share a slot.
const RESERVE_CATCH_UP_SCRIPT = `
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local wanted = tonumber(ARGV[3])
local window = tonumber(ARGV[4])
local start = tonumber(redis.call("GET", KEYS[1]) or "0")
if start < now then start = now end

local free = math.floor((now + window - start) / interval + 0.000001)
local count = math.max(0, math.min(wanted, free))
if count > 0 then
  redis.call("SET", KEYS[1], string.format("%.0f", start + count * interval), "PX", 2 * window)
end
return {string.format("%.0f", start), count}
`;

/**
 * Send times (ms) for up to `wanted` missed comments, at most `dailyLimit` per
 * 24 hours: the day is cut into that many equal slots and each comment gets a
 * random moment in its own. Returns fewer than asked, or none, once the next 24
 * hours are full; the rest waits for a later catch-up.
 */
export async function reserveCatchUpSlots(
  instagramAccountId: string,
  wanted: number,
  dailyLimit: number,
  now: number = Date.now()
): Promise<number[]> {
  if (wanted <= 0 || dailyLimit <= 0) return [];
  const interval = CATCH_UP_WINDOW_MS / dailyLimit;
  const result = await getRedis().eval(
    RESERVE_CATCH_UP_SCRIPT,
    1,
    `catchup:next:${instagramAccountId}`,
    now,
    interval,
    wanted,
    CATCH_UP_WINDOW_MS
  );
  const [start, count] = (Array.isArray(result) ? result : [now, 0]).map(Number);
  // 80% of the slot, so two neighbours can never land together.
  return Array.from({ length: count }, (_, i) =>
    Math.round(start + (i + Math.random() * 0.8) * interval)
  );
}

// Export constants for use in tests
export {
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW,
  REQUEUE_DELAY_MS,
  MAX_REQUEUE_ATTEMPTS,
  DAILY_RATE_LIMIT_WINDOW,
};
