/**
 * Comment reconciliation (polling safety net).
 *
 * Instagram webhooks are best-effort and never fire for a large class of
 * comments (collapsed "load more" comments, non-follower / low-signal accounts,
 * anything Instagram filters). Those comments are otherwise invisible: never
 * replied to, never DM'd.
 *
 * This sweep is deliberately narrow. For each active campaign it looks only at
 * that campaign's post, only at recent comments, and acts on a comment ONLY when
 * both are true:
 *   1. the comment matches the campaign keyword, and
 *   2. the account owner has not already replied to it.
 * The reply check reads the comment's actual replies on Instagram, so a comment
 * you (or the tool) already answered is skipped — the poll never re-touches
 * handled comments. Each sweep is capped so it can never flood the comment API
 * (which Instagram rate-limits aggressively, error 368).
 *
 * It runs on an interval in the worker process because Vercel's free crons only
 * fire once a day. Matching and sending reuse the worker's processComment, so
 * rate limiting and logging behave exactly as for webhook-delivered comments.
 *
 * Known limitation, handled not fixed: comments removed by Instagram's Hidden
 * Words / spam filter may not be returned by the Graph API at all. Disable that
 * filter on the account to widen results.
 */

import { reserveCatchUpSlots } from "@/lib/utils/rate-limiter";
import { randomReplyDelayMs, type ReplyPacing } from "@/lib/queue/reply-delay";
import { campaignPostIds } from "@/lib/campaigns/posts";
import { MAX_COMMENT_SEND_ATTEMPTS } from "@/lib/queue/comment-delivery";
import { hasLegacyUnconfirmedDelivery } from "@/lib/instagram/delivery-errors";
import { prisma } from "@/lib/db/client";
import { getDMQueue } from "@/lib/queue/client";
import {
  getRecentMediaComments,
  getUserMedia,
  MetaApiError,
  type InstagramComment,
} from "@/lib/instagram/provider";
import {
  createInstagramContext,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { matchKeywords } from "@/lib/utils/keyword-matcher";

// Only consider comments from the last few days — older ones are outside
// Instagram's private-reply window anyway, so a DM to them would just fail.
const LOOKBACK_HOURS = Number(process.env.COMMENT_POLL_LOOKBACK_HOURS ?? 72);
// Hard cap on how many new comments a single campaign can enqueue per sweep, so
// a viral post drains gradually instead of bursting into the comment API.
const MAX_NEW_PER_SWEEP = Number(process.env.COMMENT_POLL_MAX_PER_SWEEP ?? 30);
// For "any post" campaigns, how many recent posts to scan.
const RECENT_MEDIA_LIMIT = 10;

// Instagram accepts a private reply (the DM) up to 7 days after the comment.
// A manual catch-up stops a few hours short of that, so a send the rate
// limiter pushes back a little still lands inside the window.
const MANUAL_LOOKBACK_HOURS = Number(
  process.env.MANUAL_SWEEP_LOOKBACK_HOURS ?? 7 * 24 - 6
);
// A manual catch-up is one click on a post that took off, so it takes every
// matching comment. Sends still drain at the per-account rate limit.
const MANUAL_MAX_PER_MEDIA = Number(process.env.MANUAL_SWEEP_MAX ?? 800);

const AUTOMATION_SELECT = {
  id: true,
  name: true,
  postId: true,
  postIds: true,
  matchAnyPost: true,
  matchAnyWord: true,
  keywords: true,
  wholeWordMatch: true,
  publicReplyEnabled: true,
  workspaceId: true,
  instagramAccount: {
    select: {
      id: true,
      instagramId: true,
      username: true,
      accessToken: true,
      provider: true,
      workspaceId: true,
      zernioAccountId: true,
      replyDelayMinSeconds: true,
      replyDelayMaxSeconds: true,
      lateReplyPercent: true,
      lateReplyMinSeconds: true,
      lateReplyMaxSeconds: true,
      catchUpDailyLimit: true,
    },
  },
} as const;

export interface SweepStat {
  campaign: string;
  keywords: string;
  matched: number;
  alreadyReplied: number;
  enqueued: number;
  /** Still unanswered, but past the account's daily catch-up limit. */
  waiting?: number;
  errors: string[];
}

function errMessage(error: unknown): string {
  if (error instanceof MetaApiError)
    return `Meta ${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

/** One reconciliation pass across every active campaign. */
export async function reconcileComments(): Promise<void> {
  const automations = await prisma.automation.findMany({
    where: { isActive: true, instagramAccount: { automationEnabled: true } },
    select: AUTOMATION_SELECT,
  });

  const sinceMs = Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000;
  const tokenCache = new Map<string, InstagramContext | null>();

  for (const automation of automations) {
    const stat = await sweepCampaign({
      automation: automation,
      sinceMs: sinceMs,
      maxNew: MAX_NEW_PER_SWEEP,
      tokenCache: tokenCache,
    }).catch(
      (error): SweepStat => ({
        campaign: automation.name,
        keywords: automation.keywords.join(","),
        matched: 0,
        alreadyReplied: 0,
        enqueued: 0,
        errors: [errMessage(error)],
      })
    );
    await recordSweep(automation.workspaceId, stat);
  }
}

/**
 * Manual catch-up for one campaign: the "process existing comments" button.
 *
 * Polling is off by default (it costs Redis commands around the clock), so
 * comments left before a campaign went live are never seen by the webhook
 * path. This runs the same sweep once, on demand, over the whole window in
 * which Instagram still accepts a DM. The same guards apply: comments the
 * account already answered and comments this campaign already handled are
 * skipped, so clicking twice never sends twice.
 *
 * Returns null when the campaign is not found in the workspace.
 */
export async function sweepCampaignNow({
  automationId,
  workspaceId,
  since,
  limit,
}: {
  automationId: string;
  workspaceId: string;
  /** Ignore comments older than this. */
  since?: Date;
  /** Answer at most this many per post. */
  limit?: number;
}): Promise<SweepStat | null> {
  const automation = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId },
    select: AUTOMATION_SELECT,
  });
  if (!automation) return null;

  const stat = await sweepCampaign({
    automation,
    sinceMs: Math.max(
      Date.now() - MANUAL_LOOKBACK_HOURS * 60 * 60 * 1000,
      since?.getTime() ?? 0
    ),
    maxNew: Math.min(MANUAL_MAX_PER_MEDIA, limit ?? MANUAL_MAX_PER_MEDIA),
    tokenCache: new Map(),
  });
  await recordSweep(automation.workspaceId, stat);
  return stat;
}

async function sweepCampaign({
  automation,
  sinceMs,
  maxNew,
  tokenCache,
}: {
  automation: {
    id: string;
    name: string;
    postId: string | null;
    postIds: string[];
    matchAnyPost: boolean;
    matchAnyWord: boolean;
    keywords: string[];
    wholeWordMatch: boolean;
    publicReplyEnabled: boolean;
    instagramAccount: {
      id: string;
      instagramId: string;
      username: string;
      accessToken: string;
      provider: "META" | "ZERNIO";
      workspaceId: string;
      zernioAccountId: string | null;
      catchUpDailyLimit?: number | null;
    } & ReplyPacing;
  };
  sinceMs: number;
  maxNew: number;
  tokenCache: Map<string, InstagramContext | null>;
}): Promise<SweepStat> {
  const account = automation.instagramAccount;
  const stat: SweepStat = {
    campaign: automation.name,
    keywords: automation.matchAnyWord
      ? "(any word)"
      : automation.keywords.join(","),
    matched: 0,
    alreadyReplied: 0,
    enqueued: 0,
    errors: [],
  };

  // Decrypt the account token once per sweep.
  let accessToken = tokenCache.get(account.id);
  if (accessToken === undefined) {
    try {
      accessToken = await createInstagramContext(account);
    } catch {
      accessToken = null;
    }
    tokenCache.set(account.id, accessToken);
  }
  if (!accessToken) {
    stat.errors.push("Failed to decrypt access token");
    return stat;
  }

  // Which media this campaign covers: its own posts (and their ad copies), or
  // the recent feed if it matches any post. Each ad copy remembers the post it
  // came from so the worker can match it back to this campaign.
  const mediaIds: string[] = [];
  const originalOf = new Map<string, string>();
  const ownPosts = campaignPostIds(automation);
  if (ownPosts.length > 0) {
    for (const postId of ownPosts) {
      mediaIds.push(postId);
      for (const adId of await adMediaFor(postId)) {
        if (originalOf.has(adId) || ownPosts.includes(adId)) continue;
        originalOf.set(adId, postId);
        mediaIds.push(adId);
      }
    }
  } else if (automation.matchAnyPost) {
    try {
      const media = await getUserMedia({
        context: accessToken,
        limit: RECENT_MEDIA_LIMIT,
      });
      mediaIds.push(...media.map((m) => m.id));
    } catch (error) {
      stat.errors.push(`Media list: ${errMessage(error)}`);
    }
  }
  if (mediaIds.length === 0) return stat;

  const queue = getDMQueue();
  const paced =
    account.catchUpDailyLimit !== null &&
    account.catchUpDailyLimit !== undefined;

  for (const mediaId of mediaIds) {
    let comments: InstagramComment[];
    try {
      comments = await getRecentMediaComments({
        context: accessToken,
        mediaId: mediaId,
        sinceMs: sinceMs,
      });
    } catch (error) {
      stat.errors.push(`Comments ${mediaId}: ${errMessage(error)}`);
      continue;
    }

    // Keep only comments that (a) aren't the account's own, (b) match the
    // keyword, and (c) have no reply from the account owner yet.
    const needsAction = comments.filter((c) => {
      const authorId = c.from?.id;
      if (!authorId || authorId === account.instagramId) return false;

      const matched = automation.matchAnyWord
        ? true
        : matchKeywords(
            c.text ?? "",
            automation.keywords,
            automation.wholeWordMatch
          ).matched;
      if (!matched) return false;
      stat.matched += 1;

      const ownerReplied = (c.replies?.data ?? []).some(
        (r) => r.from?.id === account.instagramId
      );
      if (ownerReplied) {
        stat.alreadyReplied += 1;
        return false;
      }
      return true;
    });
    if (needsAction.length === 0) continue;

    // Second guard against races: skip comments this campaign has already fully
    // handled. "Fully handled" depends on the campaign: if it posts a public
    // reply, the completion signal is publicReplySentAt (a DM alone is not
    // enough — the reply still has to land); otherwise a SENT DM is enough. This
    // is what lets a comment whose DM sent but whose public reply failed come
    // back and retry the reply.
    const logs = await prisma.dmLog.findMany({
      where: {
        automationId: automation.id,
        commentId: { in: needsAction.map((c) => c.id) },
      },
      select: {
        commentId: true, status: true, attempts: true, errorMessage: true,
        dmDeliveryUnconfirmed: true, publicReplySentAt: true,
        publicReplyDeliveryUnconfirmed: true, publicReplySkipped: true,
      },
    });
    const handledSet = new Set(logs.filter((log) => {
      const dmStopped = log.status === "SENT" || log.status === "SKIPPED_PLAN_LIMIT" ||
        log.dmDeliveryUnconfirmed || log.attempts >= MAX_COMMENT_SEND_ATTEMPTS ||
        (log.status === "FAILED" && hasLegacyUnconfirmedDelivery(log.errorMessage));
      // A paced catch-up is for people who got nothing: someone who already has
      // the DM does not take one of the day's few places for a public reply.
      const replyStopped = paced || !automation.publicReplyEnabled ||
        log.publicReplySentAt || log.publicReplyDeliveryUnconfirmed ||
        log.publicReplySkipped;
      return dmStopped && replyStopped;
    }).map((log) => log.commentId));

    // Oldest first, so whoever commented earliest gets answered first, capped.
    // Paced, the newest go first instead: the backlog takes days, and Instagram
    // stops accepting a DM 7 days after the comment.
    const pending = needsAction
      .filter((c) => !handledSet.has(c.id))
      .sort(
        (a, b) =>
          (Date.parse(a.timestamp) - Date.parse(b.timestamp)) * (paced ? -1 : 1)
      );
    const jobIdOf = (commentId: string) =>
      `catchup_${account.instagramId}_${commentId}`;
    let candidates = pending.slice(0, maxNew);
    let slots: number[] | null = null;
    if (paced) {
      // A paced comment can sit in the queue for a day with no DmLog row yet:
      // leave those out, or a second catch-up would give them a second place.
      const max = Math.min(maxNew, account.catchUpDailyLimit ?? 0);
      candidates = [];
      let queued = 0;
      for (const c of pending) {
        if (candidates.length >= max) break;
        if (await queue.getJob(jobIdOf(c.id))) queued += 1;
        else candidates.push(c);
      }
      slots = await reserveCatchUpSlots(
        account.instagramId,
        candidates.length,
        account.catchUpDailyLimit ?? 0
      );
      candidates = candidates.slice(0, slots.length);
      stat.waiting =
        (stat.waiting ?? 0) + pending.length - queued - candidates.length;
    }
    const fresh = candidates;

    for (const [index, c] of fresh.entries()) {
      const delay = slots
        ? Math.max(1, slots[index] - Date.now())
        : randomReplyDelayMs(account);
      // No deterministic jobId here (except paced, below): a retained completed/failed job from an
      // earlier sweep would otherwise be treated as a duplicate and silently
      // drop this add, so the comment would never be retried. Dedup is handled
      // above and by the worker's atomic, durable per-leg claims. Send attempts
      // are counted in DmLog across jobs, so a sweep cannot reset the budget.
      await queue.add("process-comment", {
        instagramAccountId: account.instagramId,
        accountConnectionId: account.id,
        commentId: c.id,
        commentText: c.text ?? "",
        commenterId: c.from!.id,
        commenterName: c.from?.username,
        mediaId,
        // When the sweep is looking at an ad, the campaign is bound to the post
        // the ad was made from: without this the worker matches nothing and
        // drops the comment, so the sweep would enqueue it again every five
        // minutes and never deliver it.
        originalMediaId: originalOf.get(mediaId),
        source: "POLLING",
        // A caught-up comment is as late as its own timestamp says.
        receivedAt: Date.parse(c.timestamp) || undefined,
      }, ...(slots
        ? // The id only has to be unique while the job waits, so it is freed as
          // soon as the job ends and a later catch-up can pick the comment up.
          [{ delay, jobId: jobIdOf(c.id), removeOnComplete: true, removeOnFail: true }]
        : delay > 0
          ? [{ delay }]
          : []));
      stat.enqueued += 1;
    }
  }

  return stat;
}

/**
 * Ad copies of a post, as seen in webhooks already received.
 *
 * Boosting a post gives it a second media id: comments left on the ad arrive
 * with the ad's `media.id` and the post's id in `original_media_id`. The sweep
 * would otherwise only ever look at the post itself, so a comment Meta fails to
 * deliver on the ad is lost for good — exactly the case this safety net exists
 * for, and the one where volume is highest.
 *
 * The ad ids are recovered from the webhooks themselves rather than from the
 * ads API, which would need ads_management on top of the permissions the app
 * already asks for. The trade-off: an ad becomes visible to the sweep only once
 * a single comment on it has arrived. That is enough for the failure being
 * covered here, where some webhooks arrive and others do not.
 */
export async function adMediaFor(postId: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRaw<{ mediaId: string | null }[]>`
      SELECT DISTINCT change->'value'->'media'->>'id' AS "mediaId"
      FROM "WebhookEvent" w,
           jsonb_array_elements(w.payload::jsonb->'entry') entry,
           jsonb_array_elements(entry->'changes') change
      WHERE change->>'field' = 'comments'
        AND change->'value'->'media'->>'original_media_id' = ${postId}
        AND w."createdAt" > now() - interval '90 days'
    `;
    return rows
      .map((r) => r.mediaId)
      .filter((id): id is string => Boolean(id) && id !== postId);
  } catch {
    // A failure here must not stop the sweep: the post itself is still checked.
    return [];
  }
}

async function recordSweep(
  workspaceId: string,
  stat: SweepStat
): Promise<void> {
  // Only log when something happened or something went wrong.
  if (stat.enqueued === 0 && stat.errors.length === 0) return;

  await prisma.operationalEvent
    .create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: stat.errors.length > 0 ? "WARNING" : "INFO",
        message: `Comment sweep "${stat.campaign}" [${stat.keywords}]: ${stat.enqueued} enqueued, ${stat.matched} matched, ${stat.alreadyReplied} already replied`,
        payload: { ...stat },
      },
    })
    .catch(() => {});
}
