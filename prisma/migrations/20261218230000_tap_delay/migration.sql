-- AlterTable
ALTER TABLE "InstagramAccount" ADD COLUMN     "tapDelayMinSeconds" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tapDelayMaxSeconds" INTEGER NOT NULL DEFAULT 0;
