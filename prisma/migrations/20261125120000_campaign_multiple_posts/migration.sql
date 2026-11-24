-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "postIds" TEXT[] NOT NULL DEFAULT '{}';

-- Backfill: existing single-post campaigns keep their post in the list.
UPDATE "Automation" SET "postIds" = ARRAY["postId"] WHERE "postId" IS NOT NULL;
