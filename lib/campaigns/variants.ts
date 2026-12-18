/** Most wordings one message of a campaign can rotate through. */
export const MAX_MESSAGE_VARIANTS = 200;

/** Instagram rejects longer DMs; an intro is added in front of the DM text. */
export const MAX_DM_LENGTH = 1000;
export const MAX_INTRO_LENGTH = 200;

/**
 * The rotating lists of a campaign. At 200 wordings each they weigh far more
 * than the rest of the row, so list views and the worker's per-comment lookup
 * leave them out (`omit: VARIANT_LISTS`) and load them on their own.
 */
export const VARIANT_LISTS = {
  publicReplyMessages: true,
  openingDmMessages: true,
  lateOpeningDmMessages: true,
  followPromptMessages: true,
  dmIntroMessages: true,
} as const;

/** Trim, drop empties, and drop repeats so no wording comes up twice as often. */
export function cleanVariants(list: string[]): string[] {
  return [...new Set(list.map((m) => m.trim()).filter(Boolean))];
}
