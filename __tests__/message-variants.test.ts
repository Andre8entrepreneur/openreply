import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: vi.fn() }));

import { variantIndex } from "../lib/queue/message-variants";
import { cleanVariants } from "../lib/campaigns/variants";
import {
  isLateReply,
  LATE_AFTER_MS,
  publicToDmPauseMs,
  randomReplyDelayMs,
  randomTapDelayMs,
} from "../lib/queue/reply-delay";

describe("variantIndex", () => {
  it.each([2, 3, 4, 10, 200])("deals a list of %i like a deck", (size) => {
    for (const seed of ["a", "b", "variant:cmx:public"]) {
      const drawn = Array.from({ length: size * 12 }, (_, turn) =>
        variantIndex(turn, size, seed)
      );
      for (let deck = 0; deck < 12; deck++)
        expect(new Set(drawn.slice(deck * size, (deck + 1) * size)).size).toBe(size);
      for (let i = 1; i < drawn.length; i++) expect(drawn[i]).not.toBe(drawn[i - 1]);
    }
  });

  it("does not deal every deck, or every campaign, in the same order", () => {
    const deck = (seed: string, n: number) =>
      Array.from({ length: 200 }, (_, i) => variantIndex(n * 200 + i, 200, seed)).join();
    expect(deck("a", 0)).not.toBe(deck("a", 1));
    expect(deck("a", 0)).not.toBe(deck("b", 0));
  });

  it("handles a single wording", () => {
    expect(variantIndex(7, 1, "a")).toBe(0);
  });
});

describe("reply delay", () => {
  it("answers right away when nothing is set", () => {
    expect(randomReplyDelayMs({})).toBe(0);
    expect(publicToDmPauseMs({})).toBe(0);
  });

  it("stays within the bounds and actually varies", () => {
    const pacing = { replyDelayMinSeconds: 30, replyDelayMaxSeconds: 180 };
    const delays = Array.from({ length: 2000 }, () => randomReplyDelayMs(pacing));
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(30_000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(180_000);
    expect(new Set(delays).size).toBeGreaterThan(1500);
  });

  it("sends about the chosen share late, and those count as late", () => {
    const pacing = {
      replyDelayMinSeconds: 30,
      replyDelayMaxSeconds: 180,
      lateReplyPercent: 20,
      lateReplyMinSeconds: 600,
      lateReplyMaxSeconds: 2700,
    };
    const delays = Array.from({ length: 5000 }, () => randomReplyDelayMs(pacing));
    const late = delays.filter((ms) => ms >= 600_000);
    expect(late.length / delays.length).toBeGreaterThan(0.16);
    expect(late.length / delays.length).toBeLessThan(0.24);
    for (const ms of delays)
      expect(isLateReply(0, ms)).toBe(ms >= LATE_AFTER_MS);
  });

  it("waits a little after a tap, separately from comments", () => {
    expect(randomTapDelayMs({ replyDelayMinSeconds: 30, replyDelayMaxSeconds: 180 })).toBe(0);
    for (let i = 0; i < 500; i++) {
      const ms = randomTapDelayMs({ tapDelayMinSeconds: 6, tapDelayMaxSeconds: 25 });
      expect(ms).toBeGreaterThanOrEqual(6_000);
      expect(ms).toBeLessThanOrEqual(25_000);
    }
  });

  it("never calls an answer late when the arrival time is unknown", () => {
    expect(isLateReply(undefined)).toBe(false);
  });
});

describe("cleanVariants", () => {
  it("drops blanks and repeats", () => {
    expect(cleanVariants([" a ", "", "b", "a"])).toEqual(["a", "b"]);
  });
});
