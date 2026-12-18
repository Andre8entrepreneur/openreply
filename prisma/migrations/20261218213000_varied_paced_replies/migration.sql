-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "openingDmMessages" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "lateOpeningDmMessages" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "followPromptMessages" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "dmIntroMessages" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "InstagramAccount" ADD COLUMN     "replyDelayMinSeconds" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "replyDelayMaxSeconds" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lateReplyPercent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lateReplyMinSeconds" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lateReplyMaxSeconds" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "publicReplyHourlyLimit" INTEGER;

-- AlterTable
ALTER TABLE "DmLog" ADD COLUMN     "publicReplySkipped" BOOLEAN NOT NULL DEFAULT false;
