-- Phase 5 (feature 12): timing facts for the new correlation candidates.
-- Additive only: nullable measurements plus two defaulted counters on the
-- existing CalendarDaySummary cache. Existing rows read factsVersion = 0 and
-- are recomputed lazily by the Insights correlation read.
ALTER TABLE "CalendarDaySummary" ADD COLUMN "lastMealMinute" INTEGER;
ALTER TABLE "CalendarDaySummary" ADD COLUMN "caffeineMg" DOUBLE PRECISION;
ALTER TABLE "CalendarDaySummary" ADD COLUMN "lateCaffeineMg" DOUBLE PRECISION;
ALTER TABLE "CalendarDaySummary" ADD COLUMN "plannedAhead" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CalendarDaySummary" ADD COLUMN "factsVersion" INTEGER NOT NULL DEFAULT 0;
