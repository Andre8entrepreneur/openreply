import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, getMediaCaption, redis } = vi.hoisted(() => ({
  mockPrisma: {
    automation: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
  },
  getMediaCaption: vi.fn(),
  redis: { get: vi.fn(), set: vi.fn() },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => redis }));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({ provider: "META", accessToken: "t" }),
  hasInstagramCredentials: () => true,
  getMediaCaption,
  getAllUserMedia: vi.fn(),
  getUserMedia: vi.fn(),
}));

import {
  attachCaptionMatches,
  captionMatches,
  mergeCaptionMatches,
} from "@/lib/campaigns/caption";

describe("captionMatches", () => {
  it("ignores case, accents and extra spaces", () => {
    expect(captionMatches("Le  SYSTÈME complet 🔥", "systeme")).toBe(true);
    expect(captionMatches("Mon #Système", "#système")).toBe(true);
  });

  it("does not match other captions or an empty pattern", () => {
    expect(captionMatches("autre chose", "systeme")).toBe(false);
    expect(captionMatches("systeme", "  ")).toBe(false);
    expect(captionMatches(null, "systeme")).toBe(false);
  });
});

describe("mergeCaptionMatches", () => {
  const media = [
    { id: "r3", caption: "#systeme part 3" },
    { id: "x", caption: "other" },
    { id: "r1", caption: "#Systeme part 1" },
  ];

  it("replaces the list on a full scan", () => {
    expect(
      mergeCaptionMatches({ current: ["old"], media, pattern: "#systeme", full: true })
    ).toEqual(["r3", "r1"]);
  });

  it("only adds on an incremental scan", () => {
    expect(
      mergeCaptionMatches({ current: ["r1", "old"], media, pattern: "#systeme", full: false })
    ).toEqual(["r1", "old", "r3"]);
  });
});

describe("attachCaptionMatches", () => {
  const account = { provider: "META", accessToken: "enc", zernioAccountId: null };

  beforeEach(() => {
    mockPrisma.automation.findMany.mockReset();
    mockPrisma.automation.updateMany.mockReset().mockResolvedValue({ count: 1 });
    getMediaCaption.mockReset();
    redis.get.mockReset().mockResolvedValue(null);
    redis.set.mockReset().mockResolvedValue("OK");
  });

  it("attaches a new reel whose caption matches, then caches the caption", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { id: "sys", captionMatch: "#systeme", postIds: ["r1"], instagramAccount: account },
      { id: "other", captionMatch: "#academie", postIds: [], instagramAccount: account },
    ]);
    getMediaCaption.mockResolvedValue({ caption: "Nouveau #Système 🚀", permalink: null });

    const attached = await attachCaptionMatches({
      instagramAccountId: "ig",
      mediaId: "new_reel",
    });

    expect(attached).toBe(1);
    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith({
      where: { id: "sys", NOT: { postIds: { has: "new_reel" } } },
      data: { postIds: { push: "new_reel" } },
    });
    expect(redis.set).toHaveBeenCalledWith(
      "media_caption:new_reel",
      "Nouveau #Système 🚀",
      "EX",
      expect.any(Number)
    );
  });

  it("uses the cached caption without calling Instagram", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { id: "sys", captionMatch: "#systeme", postIds: [], instagramAccount: account },
    ]);
    redis.get.mockResolvedValue("unrelated caption");

    const attached = await attachCaptionMatches({
      instagramAccountId: "ig",
      mediaId: "reel",
    });

    expect(attached).toBe(0);
    expect(getMediaCaption).not.toHaveBeenCalled();
    expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
  });

  it("does nothing (no Instagram call) when no caption campaign needs it", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    await attachCaptionMatches({ instagramAccountId: "ig", mediaId: "reel" });
    expect(getMediaCaption).not.toHaveBeenCalled();
    expect(redis.get).not.toHaveBeenCalled();
  });

  it("never throws when the lookup fails", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { id: "sys", captionMatch: "#systeme", postIds: [], instagramAccount: account },
    ]);
    getMediaCaption.mockRejectedValue(new Error("Meta 100"));
    await expect(
      attachCaptionMatches({ instagramAccountId: "ig", mediaId: "reel" })
    ).resolves.toBe(0);
  });
});
