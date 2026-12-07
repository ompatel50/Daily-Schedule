-- Quick Add Food (barcode / label scan). Additive only: two nullable columns
-- on FoodItem (soft delete + capture source) and one new table. No existing
-- row is rewritten.

-- AlterTable
ALTER TABLE "FoodItem" ADD COLUMN     "captureSource" TEXT,
ADD COLUMN     "deletedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "FoodLabelScan" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "foodItemId" TEXT,
    "barcode" TEXT,
    "status" TEXT NOT NULL DEFAULT 'extracted',
    "model" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "extraction" TEXT,
    "flags" TEXT,
    "panelImage" BYTEA,
    "panelMime" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FoodLabelScan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FoodLabelScan_userId_createdAt_idx" ON "FoodLabelScan"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "FoodLabelScan_foodItemId_idx" ON "FoodLabelScan"("foodItemId");

-- CreateIndex
CREATE INDEX "FoodItem_userId_deletedAt_idx" ON "FoodItem"("userId", "deletedAt");

-- AddForeignKey
ALTER TABLE "FoodLabelScan" ADD CONSTRAINT "FoodLabelScan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FoodLabelScan" ADD CONSTRAINT "FoodLabelScan_foodItemId_fkey" FOREIGN KEY ("foodItemId") REFERENCES "FoodItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
