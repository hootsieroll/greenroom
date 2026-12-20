-- CreateEnum
CREATE TYPE "ListingCheckOutcome" AS ENUM ('applied', 'held', 'skipped');

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "removedAt" TIMESTAMPTZ(3),
ADD COLUMN     "removedByCheckId" UUID;

-- CreateTable
CREATE TABLE "ListingCheck" (
    "id" UUID NOT NULL,
    "sourceId" UUID NOT NULL,
    "ingestRunId" VARCHAR(128) NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "listedCount" INTEGER NOT NULL,
    "listedThrough" TIMESTAMPTZ(3),
    "comparedCount" INTEGER NOT NULL,
    "outcome" "ListingCheckOutcome" NOT NULL,
    "missingEventIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "restoredEventIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "note" VARCHAR(1000),
    "checkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListingCheck_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ListingCheck_sourceId_checkedAt_idx" ON "ListingCheck"("sourceId", "checkedAt");

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_removedByCheckId_fkey" FOREIGN KEY ("removedByCheckId") REFERENCES "ListingCheck"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingCheck" ADD CONSTRAINT "ListingCheck_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE CASCADE ON UPDATE CASCADE;

