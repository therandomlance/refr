-- Covering indexes for Browse Folders, Duplicates, Visual Groups, and date-sorted filetype: filters
CREATE INDEX IF NOT EXISTS "FilePath_path_fileId_idx" ON "FilePath"("path", "fileId");
CREATE INDEX IF NOT EXISTS "FileMeta_duplicateOf_dhash_fileId_idx" ON "FileMeta"("duplicateOf", "dhash", "fileId");
CREATE INDEX IF NOT EXISTS "VisualClusterMember_clusterId_rank_fileId_idx" ON "VisualClusterMember"("clusterId", "rank", "fileId");
CREATE INDEX IF NOT EXISTS "File_mediaType_mtime_id_idx" ON "File"("mediaType", "mtime", "id");

-- Drop subsumed narrower indexes
DROP INDEX IF EXISTS "FileMeta_duplicateOf_fileId_idx";
DROP INDEX IF EXISTS "VisualClusterMember_clusterId_rank_idx";
DROP INDEX IF EXISTS "File_mediaType_idx";
