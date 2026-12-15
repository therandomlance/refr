-- CreateTable
CREATE TABLE "FileColor" (
    "fileId" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "hex" TEXT NOT NULL,
    "l" REAL NOT NULL,
    "a" REAL NOT NULL,
    "b" REAL NOT NULL,
    "weight" REAL NOT NULL,

    PRIMARY KEY ("fileId", "rank"),
    CONSTRAINT "FileColor_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "FileColor_l_a_b_fileId_idx" ON "FileColor"("l", "a", "b", "fileId");
