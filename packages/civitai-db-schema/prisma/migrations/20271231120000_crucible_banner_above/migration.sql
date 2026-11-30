-- The host's header layout. false (every existing row) keeps the info card over the banner from
-- `sm` up; true puts the banner above the card at every width.
--
-- Apply BEFORE the web release that carries it: the crucible page selects this column.
-- Before applying, check whether a publication carries "Crucible" without a column list
-- (SELECT pubname, attnames FROM pg_publication_tables WHERE tablename = 'Crucible'): its
-- subscribers would then need the column added first.
ALTER TABLE "Crucible" ADD COLUMN IF NOT EXISTS "bannerAbove" BOOLEAN NOT NULL DEFAULT false;
