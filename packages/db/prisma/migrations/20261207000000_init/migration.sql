-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateEnum
CREATE TYPE "SourceType" AS ENUM ('venue_site', 'social', 'calendar', 'flyer', 'submission');

-- CreateEnum
CREATE TYPE "AgeRestriction" AS ENUM ('all_ages', '18_plus', '21_plus', 'unknown');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('scheduled', 'cancelled', 'postponed', 'sold_out');

-- CreateEnum
CREATE TYPE "PerformerRole" AS ENUM ('headliner', 'support');

-- CreateEnum
CREATE TYPE "IngestRunStatus" AS ENUM ('running', 'succeeded', 'partial', 'failed');

-- CreateEnum
CREATE TYPE "CandidateOutcome" AS ENUM ('pending', 'created', 'merged', 'unchanged', 'rejected');

-- CreateTable
CREATE TABLE "Venue" (
    "id" UUID NOT NULL,
    "slug" VARCHAR(100) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "normalizedName" VARCHAR(200) NOT NULL,
    "aliases" VARCHAR(200)[] DEFAULT ARRAY[]::VARCHAR(200)[],
    "street" VARCHAR(200),
    "city" VARCHAR(100) NOT NULL,
    "region" CHAR(2) NOT NULL,
    "postalCode" VARCHAR(10),
    "timezone" VARCHAR(64) NOT NULL,
    "websiteUrl" VARCHAR(2048),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Venue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Performer" (
    "id" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "normalizedName" VARCHAR(200) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Performer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Event" (
    "id" UUID NOT NULL,
    "venueId" UUID NOT NULL,
    "title" VARCHAR(300) NOT NULL,
    "normalizedTitle" VARCHAR(300) NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "startsOn" DATE NOT NULL,
    "doorsAt" TIMESTAMPTZ(3),
    "endsAt" TIMESTAMPTZ(3),
    "timezone" VARCHAR(64) NOT NULL,
    "isFree" BOOLEAN NOT NULL,
    "priceMin" DECIMAL(8,2),
    "priceMax" DECIMAL(8,2),
    "priceCurrency" CHAR(3) NOT NULL DEFAULT 'USD',
    "priceNotes" VARCHAR(500),
    "ageRestriction" "AgeRestriction" NOT NULL,
    "status" "EventStatus" NOT NULL,
    "ticketUrl" VARCHAR(2048),
    "description" VARCHAR(5000),
    "genres" VARCHAR(50)[] DEFAULT ARRAY[]::VARCHAR(50)[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventPerformer" (
    "eventId" UUID NOT NULL,
    "performerId" UUID NOT NULL,
    "role" "PerformerRole" NOT NULL,
    "billingOrder" SMALLINT NOT NULL,

    CONSTRAINT "EventPerformer_pkey" PRIMARY KEY ("eventId","performerId")
);

-- CreateTable
CREATE TABLE "EventSource" (
    "id" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "sourceId" UUID,
    "type" "SourceType" NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Source" (
    "id" UUID NOT NULL,
    "type" "SourceType" NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "venueId" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "fetchIntervalHours" SMALLINT NOT NULL DEFAULT 24,
    "lastFetchedAt" TIMESTAMPTZ(3),
    "lastContentHash" VARCHAR(128),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Source_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IngestRun" (
    "id" VARCHAR(128) NOT NULL,
    "status" "IngestRunStatus" NOT NULL DEFAULT 'running',
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),
    "candidatesReceived" INTEGER NOT NULL DEFAULT 0,
    "candidatesCreated" INTEGER NOT NULL DEFAULT 0,
    "candidatesMerged" INTEGER NOT NULL DEFAULT 0,
    "candidatesRejected" INTEGER NOT NULL DEFAULT 0,
    "notes" VARCHAR(2000),

    CONSTRAINT "IngestRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RawCandidate" (
    "id" UUID NOT NULL,
    "candidateKey" VARCHAR(256) NOT NULL,
    "ingestRunId" VARCHAR(128) NOT NULL,
    "messageId" UUID NOT NULL,
    "schemaVersion" VARCHAR(8) NOT NULL,
    "sourceType" "SourceType" NOT NULL,
    "sourceUrl" VARCHAR(2048) NOT NULL,
    "sourceFetchedAt" TIMESTAMPTZ(3) NOT NULL,
    "snapshotKey" VARCHAR(1024) NOT NULL,
    "sourceId" UUID,
    "venueIdHint" VARCHAR(64),
    "venueName" VARCHAR(200) NOT NULL,
    "venueAddress" VARCHAR(300),
    "title" VARCHAR(300) NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL,
    "confidence" REAL NOT NULL,
    "uncertainFields" VARCHAR(100)[] DEFAULT ARRAY[]::VARCHAR(100)[],
    "extractedByAgent" VARCHAR(100) NOT NULL,
    "extractedByModel" VARCHAR(200) NOT NULL,
    "payload" JSONB NOT NULL,
    "contentHash" CHAR(64) NOT NULL,
    "normalizedTitle" VARCHAR(300) NOT NULL,
    "normalizedVenue" VARCHAR(200) NOT NULL,
    "startsOn" DATE NOT NULL,
    "outcome" "CandidateOutcome" NOT NULL DEFAULT 'pending',
    "rejectReason" VARCHAR(1000),
    "eventId" UUID,
    "matchScore" REAL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),

    CONSTRAINT "RawCandidate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Venue_slug_key" ON "Venue"("slug");

-- CreateIndex
CREATE INDEX "Venue_aliases_idx" ON "Venue" USING GIN ("aliases");

-- CreateIndex
CREATE UNIQUE INDEX "Venue_normalizedName_city_region_key" ON "Venue"("normalizedName", "city", "region");

-- CreateIndex
CREATE UNIQUE INDEX "Performer_normalizedName_key" ON "Performer"("normalizedName");

-- CreateIndex
CREATE INDEX "Performer_normalizedName_trgm_idx" ON "Performer" USING GIN ("normalizedName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Event_startsAt_idx" ON "Event"("startsAt");

-- CreateIndex
CREATE INDEX "Event_normalizedTitle_trgm_idx" ON "Event" USING GIN ("normalizedTitle" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "Event_dedupe_key" ON "Event"("venueId", "startsOn", "normalizedTitle");

-- CreateIndex
CREATE INDEX "EventPerformer_performerId_idx" ON "EventPerformer"("performerId");

-- CreateIndex
CREATE INDEX "EventSource_sourceId_idx" ON "EventSource"("sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "EventSource_eventId_url_key" ON "EventSource"("eventId", "url");

-- CreateIndex
CREATE UNIQUE INDEX "Source_url_key" ON "Source"("url");

-- CreateIndex
CREATE INDEX "Source_venueId_idx" ON "Source"("venueId");

-- CreateIndex
CREATE INDEX "IngestRun_startedAt_idx" ON "IngestRun"("startedAt");

-- CreateIndex
CREATE INDEX "RawCandidate_candidateKey_receivedAt_idx" ON "RawCandidate"("candidateKey", "receivedAt");

-- CreateIndex
CREATE INDEX "RawCandidate_eventId_idx" ON "RawCandidate"("eventId");

-- CreateIndex
CREATE INDEX "RawCandidate_outcome_idx" ON "RawCandidate"("outcome");

-- CreateIndex
CREATE UNIQUE INDEX "RawCandidate_ingestRunId_candidateKey_key" ON "RawCandidate"("ingestRunId", "candidateKey");

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventPerformer" ADD CONSTRAINT "EventPerformer_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventPerformer" ADD CONSTRAINT "EventPerformer_performerId_fkey" FOREIGN KEY ("performerId") REFERENCES "Performer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSource" ADD CONSTRAINT "EventSource_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventSource" ADD CONSTRAINT "EventSource_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Source" ADD CONSTRAINT "Source_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawCandidate" ADD CONSTRAINT "RawCandidate_ingestRunId_fkey" FOREIGN KEY ("ingestRunId") REFERENCES "IngestRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawCandidate" ADD CONSTRAINT "RawCandidate_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "Source"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawCandidate" ADD CONSTRAINT "RawCandidate_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE SET NULL ON UPDATE CASCADE;

