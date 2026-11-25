"use client";

/* eslint-disable @next/next/no-img-element */

/**
 * Caption Match Preview
 *
 * Live list of the posts/reels whose caption contains the campaign's text, so
 * the user sees what the campaign will cover before saving. Shares the post
 * library cache with the post picker.
 */

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";
import { readCache, writeCache } from "@/lib/client-cache";
import { captionMatches } from "@/lib/campaigns/caption-match";

interface LibraryPost {
  id: string;
  caption?: string;
  thumbnail_url?: string;
  media_url?: string;
}

const SHOWN = 12;

export default function CaptionMatchPreview({
  instagramAccountId,
  pattern,
}: {
  instagramAccountId?: string | null;
  pattern: string;
}) {
  const { t } = useI18n();
  const [posts, setPosts] = useState<LibraryPost[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams();
    if (instagramAccountId) params.set("instagramAccountId", instagramAccountId);
    params.set("all", "true");
    const cacheKey = `ig-posts:${instagramAccountId ?? "default"}`;
    const cached = readCache<LibraryPost[]>(cacheKey, 15 * 60 * 1000);
    /* eslint-disable react-hooks/set-state-in-effect */
    if (cached.data) setPosts(cached.data);
    /* eslint-enable react-hooks/set-state-in-effect */
    fetch(`/api/instagram/posts?${params}`)
      .then((r) => r.json())
      .then((data) => {
        if (cancelled || !data.success) return;
        setPosts(data.data);
        writeCache(cacheKey, data.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [instagramAccountId]);

  if (!pattern.trim()) {
    return (
      <p className="text-xs text-muted">
        {t("Type a word, hashtag or phrase from your captions.")}
      </p>
    );
  }
  if (!posts) {
    return <p className="text-xs text-muted">{t("Loading your posts…")}</p>;
  }

  const matches = posts.filter((p) => captionMatches(p.caption, pattern));

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted">
        {t("{count} posts match today. New reels with this caption join automatically.", {
          count: matches.length,
        })}
      </p>
      {matches.length > 0 && (
        <div className="grid grid-cols-6 gap-1">
          {matches.slice(0, SHOWN).map((p) => {
            const thumb = p.thumbnail_url ?? p.media_url;
            return thumb ? (
              <img
                key={p.id}
                src={thumb}
                alt={p.caption?.slice(0, 50) ?? t("Instagram post")}
                loading="lazy"
                className="aspect-square w-full rounded object-cover"
              />
            ) : (
              <div key={p.id} className="aspect-square rounded bg-surface" />
            );
          })}
        </div>
      )}
      {matches.length > SHOWN && (
        <p className="text-[11px] text-muted">
          {t("+{count} more", { count: matches.length - SHOWN })}
        </p>
      )}
    </div>
  );
}
