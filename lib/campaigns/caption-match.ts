/**
 * Caption matching, shared by the server and the campaign builder's preview
 * (no server imports here, so it is safe in client components).
 */

export const MAX_CAPTION_MATCH_LENGTH = 200;

/** Lowercase, accents stripped, whitespace collapsed. */
export function normalizeCaption(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether a caption contains the campaign's text. An empty pattern never matches. */
export function captionMatches(
  caption: string | null | undefined,
  pattern: string | null | undefined
): boolean {
  const needle = normalizeCaption(pattern ?? "");
  if (!needle || !caption) return false;
  return normalizeCaption(caption).includes(needle);
}
