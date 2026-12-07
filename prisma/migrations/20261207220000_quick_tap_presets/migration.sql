-- Water and caffeine quick-tap presets. Additive only: one nullable column on
-- User. Taps themselves are ordinary HealthMetric rows (hydration_ml /
-- caffeine_mg) — there is no new table. No existing row is rewritten.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "quickTapPresets" TEXT;
