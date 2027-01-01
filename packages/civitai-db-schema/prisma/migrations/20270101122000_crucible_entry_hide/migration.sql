CREATE TABLE "CrucibleEntryHide" (
    "judgeId" INTEGER NOT NULL,
    "entryId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CrucibleEntryHide_pkey" PRIMARY KEY ("judgeId", "entryId"),
    CONSTRAINT "CrucibleEntryHide_judgeId_fkey" FOREIGN KEY ("judgeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CrucibleEntryHide_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "CrucibleEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "CrucibleEntryHide_entryId_idx" ON "CrucibleEntryHide"("entryId");
