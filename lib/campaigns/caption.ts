/**
 * Caption-matched campaigns: a campaign with `captionMatch` covers every
 * post/reel whose caption contains that text. Matching posts are stored in
 * `postIds` like hand-picked ones, so the worker, the catch-up sweep and the
 * stats all work unchanged. Posts join the list three ways:
 *
 * - on save: the library is scanned (syncCaptionCampaign, full);
 * - on the daily cron: the most recent posts are checked (syncCaptionCampaigns);
 * - on a post's first comment: the worker reads its caption and attaches it
 *   before matching (attachCaptionMatches), so a brand-new reel is answered
 *   right away without any polling.
 */

import { prisma } from "@/lib/db/client";
import {
  createInstagramContext,
  getAllUserMedia,
  getMediaCaption,
  getUserMedia,
  hasInstagramCredentials,
  type InstagramContext,
  type ProviderAccount,
} from "@/lib/instagram/provider";
import { getRedisConnection } from "@/lib/queue/client";
import { MAX_CAMPAIGN_POSTS } from "@/lib/campaigns/posts";

import { captionMatches } from "@/lib/campaigns/caption-match";

export {
  MAX_CAPTION_MATCH_LENGTH,
  captionMatches,
  normalizeCaption,
} from "@/lib/campaigns/caption-match";

type SyncMedia = { id: string; caption?: string; permalink?: string };

/**
 * New post list for a caption campaign. `full` replaces the list with exactly
 * the matching posts (used on save, so changing the text drops old matches);
 * otherwise matches are added to the current list and nothing is removed.
 */
export function mergeCaptionMatches({
  current,
  media,
  pattern,
  full,
}: {
  current: string[];
  media: SyncMedia[];
  pattern: string;
  full: boolean;
}): string[] {
  const matches = media
    .filter((m) => captionMatches(m.caption, pattern))
    .map((m) => m.id);
  const base = full ? [] : current;
  const out = [...base];
  for (const id of matches) if (!out.includes(id)) out.push(id);
  return out.slice(0, MAX_CAMPAIGN_POSTS);
}

async function contextFor(
  account: ProviderAccount
): Promise<InstagramContext | null> {
  if (!hasInstagramCredentials(account)) return null;
  try {
    return await createInstagramContext(account);
  } catch {
    return null;
  }
}

async function saveList(
  automationId: string,
  postIds: string[],
  media: SyncMedia[]
) {
  const primary = postIds[0] ?? null;
  const permalink = primary
    ? (media.find((m) => m.id === primary)?.permalink ?? null)
    : null;
  await prisma.automation.update({
    where: { id: automationId },
    data: {
      postIds,
      postId: primary,
      ...(permalink ? { postUrl: permalink } : primary ? {} : { postUrl: null }),
    },
  });
}

/**
 * Scan the account's library and store the posts matching one campaign's
 * caption text. Returns the number of matched posts, or null when the library
 * could not be read (the campaign is then left as it was).
 */
export async function syncCaptionCampaign(
  automationId: string,
  { full = true }: { full?: boolean } = {}
): Promise<number | null> {
  const automation = await prisma.automation.findUnique({
    where: { id: automationId },
    include: { instagramAccount: true },
  });
  if (!automation?.captionMatch) return null;
  const context = await contextFor(automation.instagramAccount);
  if (!context) return null;
  let media: SyncMedia[];
  try {
    media = full
      ? await getAllUserMedia({ context, max: 500 })
      : await getUserMedia({ context, limit: 25 });
  } catch (error) {
    console.error(
      "[caption-campaigns] media fetch failed",
      automationId,
      error instanceof Error ? error.message : error
    );
    return null;
  }
  const next = mergeCaptionMatches({
    current: automation.postIds,
    media,
    pattern: automation.captionMatch,
    full,
  });
  const changed =
    next.length !== automation.postIds.length ||
    next.some((id, i) => automation.postIds[i] !== id);
  if (changed) await saveList(automation.id, next, media);
  return next.length;
}

/** Daily: add recent matching posts to every active caption campaign. */
export async function syncCaptionCampaigns(): Promise<{
  checked: number;
  failed: number;
}> {
  const campaigns = await prisma.automation.findMany({
    where: { isActive: true, captionMatch: { not: null } },
    select: { id: true },
  });
  let failed = 0;
  for (const c of campaigns) {
    if ((await syncCaptionCampaign(c.id, { full: false })) === null) failed += 1;
  }
  return { checked: campaigns.length, failed };
}

const CAPTION_CACHE_SECONDS = 3 * 24 * 3600;

async function cachedCaption(
  context: InstagramContext,
  mediaId: string
): Promise<string | null> {
  const key = `media_caption:${mediaId}`;
  let redis: ReturnType<typeof getRedisConnection> | null = null;
  try {
    redis = getRedisConnection();
    const hit = await redis.get(key);
    if (hit !== null) return hit;
  } catch {
    redis = null;
  }
  const { caption } = await getMediaCaption({ context, mediaId });
  try {
    await redis?.set(key, caption ?? "", "EX", CAPTION_CACHE_SECONDS);
  } catch {
    // cache is best-effort
  }
  return caption;
}

/**
 * Called by the worker before matching a comment: if the account has caption
 * campaigns that don't cover this post yet, read the post's caption and
 * attach it to every campaign whose text it contains. Never throws — a failed
 * lookup only means the comment is matched as before.
 */
export async function attachCaptionMatches({
  accountConnectionId,
  instagramAccountId,
  mediaId,
}: {
  accountConnectionId?: string;
  instagramAccountId: string;
  mediaId: string;
}): Promise<number> {
  try {
    const candidates = await prisma.automation.findMany({
      where: {
        ...(accountConnectionId
          ? { instagramAccountId: accountConnectionId }
          : {}),
        isActive: true,
        captionMatch: { not: null },
        NOT: { postIds: { has: mediaId } },
        instagramAccount: { instagramId: instagramAccountId },
      },
      select: {
        id: true,
        captionMatch: true,
        postIds: true,
        instagramAccount: true,
      },
    });
    const pending = candidates.filter(
      (c) =>
        typeof c.captionMatch === "string" &&
        c.captionMatch.trim() &&
        Array.isArray(c.postIds) &&
        !c.postIds.includes(mediaId) &&
        c.postIds.length < MAX_CAMPAIGN_POSTS
    );
    if (pending.length === 0) return 0;

    const context = await contextFor(pending[0].instagramAccount);
    if (!context) return 0;
    const caption = await cachedCaption(context, mediaId);

    let attached = 0;
    for (const c of pending) {
      if (!captionMatches(caption, c.captionMatch)) continue;
      // Conditional push: two comments landing at once attach the post once.
      const { count } = await prisma.automation.updateMany({
        where: { id: c.id, NOT: { postIds: { has: mediaId } } },
        data: { postIds: { push: mediaId } },
      });
      if (count > 0) {
        attached += 1;
        await prisma.automation.updateMany({
          where: { id: c.id, postId: null },
          data: { postId: mediaId },
        });
        console.log(
          `[caption-campaigns] attached ${mediaId} to campaign ${c.id}`
        );
      }
    }
    return attached;
  } catch (error) {
    console.error(
      "[caption-campaigns] attach failed",
      mediaId,
      error instanceof Error ? error.message : error
    );
    return 0;
  }
}
