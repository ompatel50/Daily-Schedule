-- Plate photos ("Snap a plated meal"). Additive only: one new table and its
-- indexes/foreign key. No existing table or row is changed.
--
--   MealPhotoScan  one plate photo read into estimated items. A draft until
--                  the reviewed rows are logged (loggedAt); unlogged drafts
--                  and their photo are swept after 24 h, like FoodLabelScan.

-- CreateTable
CREATE TABLE "MealPhotoScan" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'extracted',
    "model" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "extraction" TEXT,
    "photo" BYTEA,
    "photoMime" TEXT,
    "loggedAt" TIMESTAMP(3),
    "mealId" TEXT,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MealPhotoScan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MealPhotoScan_userId_createdAt_idx" ON "MealPhotoScan"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "MealPhotoScan_loggedAt_createdAt_idx" ON "MealPhotoScan"("loggedAt", "createdAt");

-- AddForeignKey
ALTER TABLE "MealPhotoScan" ADD CONSTRAINT "MealPhotoScan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
