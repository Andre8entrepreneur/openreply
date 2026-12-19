/**
 * Rate Limiter — Unit Tests
 *
 * Tests the hourly private-reply cap enforcement using mocked Redis.
 * Assertions derive from RATE_LIMIT_MAX so they survive a change to the cap.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGet, mockEval, mockDel, mockDecr, mockIncr, mockExpire } = vi.hoisted(() => ({
  mockIncr: vi.fn(),
  mockExpire: vi.fn(),
  mockGet: vi.fn(),
  mockEval: vi.fn(),
  mockDel: vi.fn(),
  mockDecr: vi.fn(),
}));

vi.mock("ioredis", () => {
  const MockRedis = vi.fn().mockImplementation(function (
    this: Record<string, unknown>
  ) {
    this.get = mockGet;
    this.eval = mockEval;
    this.del = mockDel;
    this.decr = mockDecr;
    this.incr = mockIncr;
    this.expire = mockExpire;
    return this;
  });
  return { default: MockRedis };
});

vi.stubEnv("REDIS_URL", "redis://localhost:6379");

import {
  checkRateLimit,
  incrementDMCounter,
  reserveDMSlot,
  releaseDMSlot,
  reserveCatchUpSlots,
  reservePublicReplySlot,
  RATE_LIMIT_MAX,
} from "../lib/utils/rate-limiter";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("checkRateLimit", () => {
  it("should allow when count is below limit", async () => {
    mockGet.mockResolvedValue("50");

    const result = await checkRateLimit("account_123");

    expect(result.allowed).toBe(true);
    expect(result.currentCount).toBe(50);
    expect(result.remainingDMs).toBe(RATE_LIMIT_MAX - 50);
    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(false);
    expect(result.reserved).toBe(false);
  });

  it("should allow when no previous count exists", async () => {
    mockGet.mockResolvedValue(null);

    const result = await checkRateLimit("account_123");

    expect(result.allowed).toBe(true);
    expect(result.currentCount).toBe(0);
    expect(result.remainingDMs).toBe(RATE_LIMIT_MAX);
  });

  it("should deny when count reaches the limit", async () => {
    mockGet.mockResolvedValue(String(RATE_LIMIT_MAX));

    const result = await checkRateLimit("account_123");

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(true);
    expect(result.shouldSkip).toBe(false);
  });

  it("should skip after max requeue attempts", async () => {
    mockGet.mockResolvedValue(String(RATE_LIMIT_MAX));

    const result = await checkRateLimit("account_123", 3);

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(true);
  });
});

describe("reserveDMSlot", () => {
  it("should atomically reserve a slot when below the hourly cap", async () => {
    mockEval.mockResolvedValue([1, 51, 139]);

    const result = await reserveDMSlot("account_123");

    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      "rate:dm:account_123",
      RATE_LIMIT_MAX,
      3600
    );
    expect(result.allowed).toBe(true);
    expect(result.reserved).toBe(true);
    expect(result.currentCount).toBe(51);
    expect(result.remainingDMs).toBe(139);
  });

  it("should recommend requeue when the atomic reserve is denied", async () => {
    mockEval.mockResolvedValue([0, RATE_LIMIT_MAX, 0]);

    const result = await reserveDMSlot("account_123", 0);

    expect(result.allowed).toBe(false);
    expect(result.reserved).toBe(false);
    expect(result.shouldRequeue).toBe(true);
    expect(result.shouldSkip).toBe(false);
  });

  it("should skip after max requeue attempts", async () => {
    mockEval.mockResolvedValue(["0", String(RATE_LIMIT_MAX), "0"]);

    const result = await reserveDMSlot("account_123", 3);

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(false);
    expect(result.shouldSkip).toBe(true);
  });
});

describe("incrementDMCounter", () => {
  it("should use the atomic reservation path", async () => {
    mockEval.mockResolvedValue([1, 51, 139]);

    const count = await incrementDMCounter("account_123");

    expect(mockEval).toHaveBeenCalled();
    expect(count).toBe(51);
  });
});

describe("releaseDMSlot", () => {
  it("hands a reserved slot back and returns the new count", async () => {
    mockDecr.mockResolvedValue(49);

    const count = await releaseDMSlot("account_123");

    expect(mockDecr).toHaveBeenCalledWith("rate:dm:account_123");
    expect(count).toBe(49);
  });

  it("clamps to zero and clears the key when nothing was reserved", async () => {
    mockDecr.mockResolvedValue(-1);

    const count = await releaseDMSlot("account_123");

    expect(count).toBe(0);
    expect(mockDel).toHaveBeenCalledWith("rate:dm:account_123");
  });
});

describe("reservePublicReplySlot", () => {
  const counts = new Map<string, number>();
  beforeEach(() => {
    counts.clear();
    mockIncr.mockImplementation(async (key: string) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key);
    });
  });

  it("has no cap, and costs nothing, until the account sets one", async () => {
    expect(await reservePublicReplySlot("ig", null)).toBe(true);
    expect(mockIncr).not.toHaveBeenCalled();
  });

  it.each([30, 7, 1])("lets through exactly %i in an hour, spread over it", async (cap) => {
    const perSlice: number[] = [];
    for (let slice = 0; slice < 6; slice++) {
      let sent = 0;
      for (let i = 0; i < 40; i++)
        if (await reservePublicReplySlot("ig", cap, slice * 600_000 + i * 1000)) sent++;
      perSlice.push(sent);
    }
    expect(perSlice.reduce((a, b) => a + b)).toBe(cap);
    expect(Math.max(...perSlice)).toBeLessThanOrEqual(Math.ceil(cap / 6));
  });

  it("sends none at all with a cap of 0", async () => {
    expect(await reservePublicReplySlot("ig", 0)).toBe(false);
  });
});

describe("reserveCatchUpSlots", () => {
  const DAY = 86_400_000;
  // The Lua script, in JS: one "next free slot" per account.
  beforeEach(() => {
    let next = 0;
    mockEval.mockImplementation(
      async (_s: string, _n: number, _k: string, now: number, interval: number, wanted: number, window: number) => {
        const start = Math.max(next, now);
        const count = Math.max(0, Math.min(wanted, Math.floor((now + window - start) / interval + 1e-6)));
        if (count > 0) next = start + count * interval;
        return [String(start), count];
      }
    );
  });

  it("spreads 100 a day over the 24 hours, never two together", async () => {
    const t = await reserveCatchUpSlots("ig", 900, 100, 1_000_000);
    expect(t).toHaveLength(100);
    expect(t[99] - t[0]).toBeGreaterThan(0.95 * DAY);
    for (let i = 1; i < t.length; i++) expect(t[i] - t[i - 1]).toBeGreaterThan(2.5 * 60_000);
  });

  it("gives nothing more until places free up, whatever the number of clicks", async () => {
    await reserveCatchUpSlots("ig", 60, 100, 1_000_000);
    expect(await reserveCatchUpSlots("ig", 900, 100, 1_000_000)).toHaveLength(40);
    expect(await reserveCatchUpSlots("ig", 900, 100, 1_000_000)).toHaveLength(0);
    expect(await reserveCatchUpSlots("ig", 900, 100, 1_000_000 + DAY / 2)).toHaveLength(50);
  });

  it("asks for nothing with a limit of 0", async () => {
    expect(await reserveCatchUpSlots("ig", 10, 0)).toEqual([]);
    expect(mockEval).not.toHaveBeenCalled();
  });
});
