-- Drop single-column indexes strictly subsumed by existing composite covering indexes
DROP INDEX IF EXISTS "FilePath_fileId_idx";
DROP INDEX IF EXISTS "FileMeta_favorite_idx";
DROP INDEX IF EXISTS "FileMeta_duplicateOf_idx";
