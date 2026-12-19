import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { sweepCampaignNow } from "@/lib/polling/comment-reconciler";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

const sweepOptionsSchema = z.object({
  since: z.iso.datetime({ offset: true }).optional(),
  limit: z.number().int().min(1).optional(),
});

// Reading a busy post's comments can take a while (Graph API pagination).
export const maxDuration = 60;

/**
 * One-shot catch-up for a campaign: answer the matching comments already on
 * its post(s), within Instagram's 7-day DM window. New comments keep arriving
 * through the webhook as usual; nothing here runs on a timer.
 */
export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can run campaigns" },
      { status: 403 }
    );
  }

  const automationId = request.nextUrl.searchParams.get("id");
  if (!automationId) {
    return NextResponse.json(
      { success: false, error: "Missing campaign ID" },
      { status: 400 }
    );
  }

  const campaign = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId: context.workspaceId },
    select: {
      isActive: true,
      postId: true,
      postIds: true,
      matchAnyPost: true,
      instagramAccount: { select: { automationEnabled: true } },
    },
  });
  if (!campaign) {
    return NextResponse.json(
      { success: false, error: "Campaign not found" },
      { status: 404 }
    );
  }
  // The worker drops comments for paused campaigns, so queueing them would do
  // nothing but cost Redis commands.
  if (!campaign.isActive || !campaign.instagramAccount.automationEnabled) {
    return NextResponse.json(
      { success: false, error: "Turn the campaign on before processing comments" },
      { status: 409 }
    );
  }
  if (!campaign.postId && campaign.postIds.length === 0 && !campaign.matchAnyPost) {
    return NextResponse.json(
      { success: false, error: "This campaign has no post yet" },
      { status: 409 }
    );
  }

  // Both optional: an empty body keeps the whole 7-day window.
  const options = sweepOptionsSchema.safeParse(
    await request.json().catch(() => ({}))
  );
  if (!options.success) {
    return NextResponse.json(
      { success: false, error: "Invalid input" },
      { status: 400 }
    );
  }

  const stat = await sweepCampaignNow({
    automationId,
    workspaceId: context.workspaceId,
    since: options.data.since ? new Date(options.data.since) : undefined,
    limit: options.data.limit,
  });
  if (!stat) {
    return NextResponse.json(
      { success: false, error: "Campaign not found" },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, data: stat });
}
