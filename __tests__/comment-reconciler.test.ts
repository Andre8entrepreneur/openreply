/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn(), findFirst: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  reconcileComments,
  sweepCampaignNow,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );
});

describe("manual catch-up (sweepCampaignNow)", () => {
  const campaign = {
    id: "campaign",
    name: "Campaign",
    workspaceId: "workspace",
    postId: POST,
    matchAnyPost: false,
    matchAnyWord: false,
    keywords: ["Aide"],
    wholeWordMatch: true,
    publicReplyEnabled: true,
    instagramAccount: {
      id: "connection",
      instagramId: "owner",
      provider: "META",
      accessToken: "test",
    },
  };

  beforeEach(() => {
    queueAdd.mockReset();
    readComments.mockReset();
    mockPrisma.automation.findFirst.mockReset();
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
  });

  it("returns null for a campaign outside the workspace", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(null);
    await expect(
      sweepCampaignNow({ automationId: "campaign", workspaceId: "other" })
    ).resolves.toBeNull();
    expect(readComments).not.toHaveBeenCalled();
  });

  it("looks back close to Instagram's 7-day DM window, not the 72h poll window", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(campaign);
    readComments.mockResolvedValue([]);
    const before = Date.now();
    await sweepCampaignNow({ automationId: "campaign", workspaceId: "workspace" });
    const sinceMs = readComments.mock.calls[0][0].sinceMs as number;
    const hours = (before - sinceMs) / 3_600_000;
    expect(hours).toBeGreaterThan(72);
    expect(hours).toBeLessThanOrEqual(7 * 24);
  });

  it("queues every unanswered match, past the 30-per-sweep poll cap", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(campaign);
    const comments = Array.from({ length: 45 }, (_, i) => ({
      id: `c${i}`,
      text: "Aide",
      from: { id: `reader${i}` },
      timestamp: new Date(Date.now() - i * 60_000).toISOString(),
    }));
    comments.push({
      id: "answered",
      text: "Aide",
      from: { id: "someone" },
      timestamp: new Date().toISOString(),
      // @ts-expect-error replies only on this fixture
      replies: { data: [{ from: { id: "owner" } }] },
    });
    readComments.mockResolvedValue(comments);

    const stat = await sweepCampaignNow({
      automationId: "campaign",
      workspaceId: "workspace",
    });

    expect(stat).toMatchObject({ matched: 46, alreadyReplied: 1, enqueued: 45 });
    expect(queueAdd).toHaveBeenCalledTimes(45);
  });

  it("sweeps every reel of a multi-reel campaign, mapping ad copies back", async () => {
    const REEL2 = "18000000000000002";
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...campaign,
      postIds: [POST, REEL2],
    });
    // Only the second reel was boosted.
    mockPrisma.$queryRaw.mockImplementation(async (strings, ...values) =>
      values.includes(REEL2) ? [{ mediaId: AD }] : []
    );
    readComments.mockImplementation(async ({ mediaId }) => [
      {
        id: `c-${mediaId}`,
        text: "Aide",
        from: { id: `reader-${mediaId}` },
        timestamp: new Date().toISOString(),
      },
    ]);

    const stat = await sweepCampaignNow({
      automationId: "campaign",
      workspaceId: "workspace",
    });

    const swept = readComments.mock.calls.map((c) => c[0].mediaId);
    expect(swept).toEqual([POST, REEL2, AD]);
    expect(stat).toMatchObject({ enqueued: 3 });
    const jobs = queueAdd.mock.calls.map((c) => c[1]);
    expect(jobs.find((j) => j.mediaId === POST).originalMediaId).toBeUndefined();
    expect(jobs.find((j) => j.mediaId === REEL2).originalMediaId).toBeUndefined();
    expect(jobs.find((j) => j.mediaId === AD).originalMediaId).toBe(REEL2);
  });
});
