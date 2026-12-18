/**
 * Which wording of a message goes out next.
 *
 * Picking at random repeats itself: with 3 replies, one in three comments gets
 * the same text as the one just before it. Instead each list is dealt like a
 * shuffled deck: every wording is used once before any comes back, and a new
 * deck never opens on the wording that closed the previous one.
 *
 * Only a counter is stored (one Redis command per message). The order is
 * derived from it, so concurrent jobs can never draw the same card.
 */

import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { VARIANT_LISTS } from "@/lib/campaigns/variants";
import { getRedisConnection } from "./client";

export type VariantKind = "public" | "opening" | "late" | "follow" | "intro";

// Long enough to outlive any quiet spell; only cleans up after deleted campaigns.
const COUNTER_TTL_SECONDS = 90 * 24 * 3600;

function shuffledOrder(size: number, seed: string): number[] {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0);
  const random = () => {
    // mulberry32
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = Array.from({ length: size }, (_, i) => i);
  for (let i = size - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/** Index of the wording for the `turn`-th message (from 0) of a list. */
export function variantIndex(turn: number, size: number, seed: string): number {
  if (size < 3) return turn % size;
  const deck = Math.floor(turn / size);
  const order = shuffledOrder(size, `${seed}:${deck}`);
  if (deck > 0) {
    const previous = shuffledOrder(size, `${seed}:${deck - 1}`);
    // Swapping the first two never touches the last card, so the previous
    // deck's last card is the same with or without its own swap.
    if (order[0] === previous[size - 1])
      [order[0], order[1]] = [order[1], order[0]];
  }
  return order[turn % size];
}

export async function pickVariant(
  automationId: string,
  kind: VariantKind,
  variants: string[] | null | undefined,
  fallback: string | null
): Promise<string | null> {
  const pool = variants ?? [];
  if (pool.length === 0) return fallback;
  if (pool.length === 1) return pool[0];

  const key = `variant:${automationId}:${kind}`;
  let turn: number;
  try {
    const redis = getRedisConnection();
    const count = await redis.incr(key);
    turn = count - 1;
    if (turn % pool.length === 0) await redis.expire(key, COUNTER_TTL_SECONDS);
  } catch {
    // Never hold a reply back because the counter is unavailable.
    turn = Math.floor(Math.random() * pool.length);
  }
  return pool[variantIndex(turn, pool.length, key)];
}

export interface VariantLists {
  publicReplyMessages: string[];
  openingDmMessages: string[];
  lateOpeningDmMessages: string[];
  followPromptMessages: string[];
  dmIntroMessages: string[];
}

// Reloaded whenever the campaign is saved (updatedAt changes), so a busy post
// does not pull the long lists from the database for every single comment.
const cache = new Map<string, { version: number; lists: VariantLists }>();

export async function loadVariantLists(automation: {
  id: string;
  updatedAt: Date;
}): Promise<VariantLists> {
  const version = automation.updatedAt?.getTime();
  const cached = cache.get(automation.id);
  if (cached && version !== undefined && cached.version === version)
    return cached.lists;

  const row = await prisma.automation.findUnique({
    where: { id: automation.id },
    select: VARIANT_LISTS,
  });
  const lists: VariantLists = {
    publicReplyMessages: row?.publicReplyMessages ?? [],
    openingDmMessages: row?.openingDmMessages ?? [],
    lateOpeningDmMessages: row?.lateOpeningDmMessages ?? [],
    followPromptMessages: row?.followPromptMessages ?? [],
    dmIntroMessages: row?.dmIntroMessages ?? [],
  };
  if (version !== undefined) cache.set(automation.id, { version, lists });
  return lists;
}
