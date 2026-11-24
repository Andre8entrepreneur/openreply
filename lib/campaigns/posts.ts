/**
 * A campaign can be attached to any number of posts/reels. The full list lives
 * in `postIds` (primary first); `postId` mirrors postIds[0] so every place that
 * shows a single thumbnail or link keeps working.
 */

/** Max posts one campaign can be attached to. */
export const MAX_CAMPAIGN_POSTS = 200;

/** Every post a campaign covers, tolerating rows from before `postIds` existed. */
export function campaignPostIds(campaign: {
  postId: string | null;
  postIds?: string[] | null;
}): string[] {
  const list = campaign.postIds?.length ? campaign.postIds : [];
  if (campaign.postId && !list.includes(campaign.postId)) {
    return [campaign.postId, ...list];
  }
  return list;
}

/**
 * Merge a requested list and a legacy single id into a clean, de-duplicated
 * list, primary first. Returns [] when neither is given.
 */
export function normalizePostIds(
  postIds: readonly string[] | null | undefined,
  postId: string | null | undefined
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined) => {
    const v = id?.trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  if (postIds && postIds.length > 0) {
    for (const id of postIds) push(id);
  } else {
    push(postId);
  }
  return out;
}
