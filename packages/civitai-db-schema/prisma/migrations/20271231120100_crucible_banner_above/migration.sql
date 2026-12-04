-- Apply BEFORE the web release that carries it: the crucible page selects this column.
-- Also check whether a publication carries "Crucible" with no column list
-- (SELECT pubname, attnames FROM pg_publication_tables WHERE tablename = 'Crucible'):
-- its subscribers would need the column added first.
ALTER TABLE "Crucible" ADD COLUMN IF NOT EXISTS "bannerAbove" BOOLEAN NOT NULL DEFAULT false;
