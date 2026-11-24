import { describe, expect, it } from "vitest";
import { campaignPostIds, normalizePostIds } from "@/lib/campaigns/posts";

describe("normalizePostIds", () => {
  it("dedupes and trims, keeping the pick order", () => {
    expect(normalizePostIds(["a", " b ", "a", "", "c"], null)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("falls back to the single legacy postId", () => {
    expect(normalizePostIds([], "p1")).toEqual(["p1"]);
    expect(normalizePostIds(undefined, "p1")).toEqual(["p1"]);
  });

  it("returns nothing when neither is given", () => {
    expect(normalizePostIds(null, null)).toEqual([]);
  });
});

describe("campaignPostIds", () => {
  it("uses the list when present", () => {
    expect(campaignPostIds({ postId: "a", postIds: ["a", "b"] })).toEqual([
      "a",
      "b",
    ]);
  });

  it("covers rows saved before the list existed", () => {
    expect(campaignPostIds({ postId: "a", postIds: [] })).toEqual(["a"]);
    expect(campaignPostIds({ postId: null })).toEqual([]);
  });
});
