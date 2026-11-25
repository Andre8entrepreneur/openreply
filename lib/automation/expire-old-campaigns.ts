import { campaignPostIds } from "@/lib/campaigns/posts";
import { prisma } from "@/lib/db/client";
import { getMediaTimestamp } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";

/**
 * Campaign auto-expiry.
 *
 * A campaign bound to one specific post is switched off once that post is
 * older than CAMPAIGN_MAX_POST_AGE_DAYS (default 30). "Any post" and
 * still-pending "next reel" campaigns have no single post, so they never
 * expire. A campaign the owner switches back on keeps its autoExpiredAt
 * stamp and is not switched off again.
 *
 * Runs once a day from /api/cron/expire-old-campaigns: one Graph API call per
 * active post campaign, no Redis.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function maxPostAgeDays(): number {
  const days = Number(process.env.CAMPAIGN_MAX_POST_AGE_DAYS ?? 30);
  return Number.isFinite(days) && days > 0 ? days : 30;
}

/** True when a post published at `timestamp` is past the expiry window. */
export function isPostExpired(
  timestamp: string,
  now: Date,
  maxAgeDays = maxPostAgeDays()
): boolean {
  const publishedMs = Date.parse(timestamp);
  if (Number.isNaN(publishedMs)) return false;
  return now.getTime() - publishedMs > maxAgeDays * DAY_MS;
}

export type ExpireOldCampaignsResult = {
  checked: number;
  expired: number;
  failed: number;
};

export async function expireOldCampaigns(
  now = new Date()
): Promise<ExpireOldCampaignsResult> {
  const campaigns = await prisma.automation.findMany({
    where: {
      isActive: true,
      autoExpiredAt: null,
      matchAnyPost: false,
      pendingNextReel: false,
      // Caption campaigns keep picking up new reels, so they never expire.
      captionMatch: null,
      OR: [{ postId: { not: null } }, { postIds: { isEmpty: false } }],
    },
    select: {
      id: true,
      name: true,
      postId: true,
      postIds: true,
      instagramAccount: { select: { provider: true, accessToken: true } },
    },
  });

  // Campaigns can share a post; look each post up once.
  const publishedAt = new Map<string, string | null>();
  let expired = 0;
  let failed = 0;

  for (const campaign of campaigns) {
    const account = campaign.instagramAccount;
    const postIds = campaignPostIds(campaign);
    // Only Meta-connected accounts can be looked up directly by media id.
    if (postIds.length === 0 || account.provider !== "META" || !account.accessToken)
      continue;

    // A campaign on several reels stays on while any one of them is still
    // inside the window, and is left alone if any age can't be read.
    let newest: string | null = null;
    let keep = false;
    for (const postId of postIds) {
      let timestamp = publishedAt.get(postId);
      if (timestamp === undefined) {
        try {
          timestamp = await getMediaTimestamp(
            decryptToken(account.accessToken),
            postId
          );
        } catch (error) {
          // Leave the campaign alone when Instagram can't tell us the post age.
          timestamp = null;
          failed += 1;
          console.error(
            "[expire-old-campaigns] post lookup failed",
            campaign.id,
            error instanceof Error ? error.message : error
          );
        }
        publishedAt.set(postId, timestamp);
      }
      if (!timestamp) {
        keep = true;
        break;
      }
      if (!isPostExpired(timestamp, now)) {
        keep = true; // still fresh
        break;
      }
      if (!newest || Date.parse(timestamp) > Date.parse(newest)) newest = timestamp;
    }
    if (keep || !newest) continue;

    await prisma.automation.update({
      where: { id: campaign.id },
      data: { isActive: false, autoExpiredAt: now },
    });
    expired += 1;
    console.log(
      `[expire-old-campaigns] switched off "${campaign.name}" (newest post from ${newest})`
    );
  }

  return { checked: campaigns.length, expired, failed };
}
