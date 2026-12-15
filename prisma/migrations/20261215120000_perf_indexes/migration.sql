-- Covering indexes for main timeline, hidden-duplicate filtering, favorites, and single-pass color search
CREATE INDEX IF NOT EXISTS "FilePath_fileId_path_idx" ON "FilePath"("fileId", "path");
CREATE INDEX IF NOT EXISTS "FileMeta_favorite_fileId_idx" ON "FileMeta"("favorite", "fileId");
CREATE INDEX IF NOT EXISTS "FileMeta_duplicateOf_fileId_idx" ON "FileMeta"("duplicateOf", "fileId");
CREATE INDEX IF NOT EXISTS "FileColor_fileId_l_a_b_weight_idx" ON "FileColor"("fileId", "l", "a", "b", "weight");
