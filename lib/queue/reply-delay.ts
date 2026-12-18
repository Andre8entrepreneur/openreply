/** The longest wait an account can ask for before a comment is answered. */
export const MAX_REPLY_DELAY_SECONDS = 6 * 3600;

/**
 * Past this wait an answer reads as late, so the opening DM uses the campaign's
 * "sorry for the wait" wordings. Measured from the comment, not from the
 * setting: a comment held back by a rate limit gets the apology too.
 */
export const LATE_AFTER_MS = 8 * 60 * 1000;

/** A tap is answered within a minute at most: the person is waiting for it. */
export const MAX_TAP_DELAY_SECONDS = 60;

export interface ReplyPacing {
  tapDelayMinSeconds?: number | null;
  tapDelayMaxSeconds?: number | null;
  replyDelayMinSeconds?: number | null;
  replyDelayMaxSeconds?: number | null;
  lateReplyPercent?: number | null;
  lateReplyMinSeconds?: number | null;
  lateReplyMaxSeconds?: number | null;
}

/** Random milliseconds between two bounds in seconds, given in either order. */
function between(a?: number | null, b?: number | null): number {
  const x = Math.max(0, a ?? 0);
  const y = Math.max(0, b ?? 0);
  const low = Math.min(x, y) * 1000;
  const high = Math.max(x, y) * 1000;
  return Math.round(low + Math.random() * (high - low));
}

/**
 * How long to wait before answering a comment, in milliseconds (0 when the
 * account has no delay). A share of the comments, lateReplyPercent, draws from
 * the longer "late" range instead, so answers do not all come at one rhythm.
 */
export function randomReplyDelayMs(account: ReplyPacing): number {
  const latePercent = account.lateReplyPercent ?? 0;
  if (latePercent > 0 && Math.random() * 100 < latePercent)
    return between(account.lateReplyMinSeconds, account.lateReplyMaxSeconds);
  return between(account.replyDelayMinSeconds, account.replyDelayMaxSeconds);
}

/** How long to wait before answering a tap on a DM button, in milliseconds. */
export function randomTapDelayMs(account: ReplyPacing): number {
  return between(account.tapDelayMinSeconds, account.tapDelayMaxSeconds);
}

/**
 * Pause between the public reply and the DM of one comment, so the two do not
 * land in the same second. Only for accounts that set a delay. Short on
 * purpose: the job holds one of the worker's slots while it waits.
 */
export function publicToDmPauseMs(account: ReplyPacing): number {
  return (account.replyDelayMaxSeconds ?? 0) > 0 ? between(8, 35) : 0;
}

export function isLateReply(receivedAt: number | undefined, now = Date.now()) {
  return receivedAt !== undefined && now - receivedAt >= LATE_AFTER_MS;
}
