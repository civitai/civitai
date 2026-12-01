-- regwrites.hq_grant_survey_badge_v1(user_id, dry): a REGISTERED WRITE. Civitai HQ grants the Birthday 2026 Team Hats
-- survey badge to one survey completer per call, through a login role (hq_regwrites) that may execute this function and
-- nothing else. The badge comes in four team colors; the function picks the completer's team's badge itself, from the
-- event join cap they hold. The caller passes only a user id, so it cannot choose a team or a cosmetic.
-- A stolen hq_regwrites password can therefore grant one of these four free badges (the holder's own team's), once,
-- to non-banned users who joined the event, one live call per transaction, and nothing more.
--
-- Apply MANUALLY, per environment, as the owner of "UserCosmetic" (from a superuser session: SET ROLE <that owner>;),
-- never as a superuser: the file refuses. BEFORE applying, DevOps creates:
-- * the schema regwrites, owned by the applying role, where registered writes live. PUBLIC gets nothing on it.
--   (Postgres lets a function be given to a new owner only if that owner may CREATE in the function's schema. A schema
--   of its own means regwrite_owner never needs CREATE on public.)
-- * the NOLOGIN role regwrite_owner, with only
--     USAGE, CREATE ON SCHEMA regwrites; USAGE ON SCHEMA public;
--     SELECT (id, "bannedAt", "deletedAt") ON "User";
--     SELECT ("userId", "cosmeticId", "claimKey") ON "UserCosmetic";
--     INSERT ("userId", "cosmeticId", "claimKey", "obtainedAt") ON "UserCosmetic".
--   regwrite_owner is granted to the applying role, so the OWNER TO below succeeds (it fails, aborting the file, if the
--   role is absent). AFTER applying, DevOps revokes CREATE ON SCHEMA regwrites from regwrite_owner (Postgres checks it
--   only at OWNER TO; a later _v2 migration re-grants it for its own apply).
-- The function runs as regwrite_owner, never as the DDL-capable applying role. The caller, hq_regwrites, needs only
-- USAGE ON SCHEMA regwrites and the EXECUTE below.
--
-- Two constants bind what the function may do, each written twice (the guard and the function; a test fails when the
-- copies differ):
-- * JOIN_CAPS, join-cap Cosmetic id -> badge Cosmetic id. The function reads only these four caps, held under claimKey
--   'claimed': the 'basic' ContentDecoration the app grants at join (getTeamCosmetic, src/server/events/base.event.ts),
--   the team of record the app's SQL readers use (roster-sync.ts, scoring/award-results.ts, crucible-team-award.ts).
--   The cap is fixed at join; an admin can reassign the live (sysRedis) team, and the badge follows the cap, as scoring
--   does. Fixed ids, so a cap added later (a restock, a gift) never widens who is eligible, and the owner needs no read
--   of "Cosmetic". No join cap: no grant (no_team). Join caps of two teams: no grant (ambiguous_team).
-- * BADGE_MAP (guard only), team name -> badge id: the four "Birthday 2026 Feedback: <Team>" badges.
-- The guard re-checks both against the database the file is applied to. It refuses unless every badge is a distinct
-- Badge, unsold (productId NULL), in no shop (CosmeticShopItem) and in no box (ItemDefinition), so a paid, shop or box
-- item can never be bound; and unless every join cap is a birthday2026 'basic' ContentDecoration whose team's badge in
-- BADGE_MAP is the one JOIN_CAPS maps it to. On a database without these ids (dev, a fresh clone) the file refuses; such
-- an environment gets its own copy with its own ids, never a weakened guard. A different badge, or any change to what
-- the function does, is a new function (_v2) in a new migration with its own review.
--
-- Re-runnable: CREATE OR REPLACE, and REVOKE/GRANT are idempotent. One transaction, so the function never exists with
-- PUBLIC still holding EXECUTE.

BEGIN;

DO $$
BEGIN
  IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'apply as the owner of "UserCosmetic" (SET ROLE <owner>), not a superuser';
  END IF;
  IF to_regnamespace('regwrites') IS NULL THEN
    RAISE EXCEPTION 'schema regwrites is missing: DevOps creates it (and regwrite_owner) before this file';
  END IF;
  IF pg_catalog.has_schema_privilege('public', 'regwrites', 'USAGE')
     OR pg_catalog.has_schema_privilege('public', 'regwrites', 'CREATE') THEN
    RAISE EXCEPTION 'PUBLIC holds USAGE or CREATE on schema regwrites; revoke it first';
  END IF;
  -- a member of the owner or of the applying role could SET ROLE and write "UserCosmetic" directly
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hq_regwrites')
     AND (pg_catalog.pg_has_role('hq_regwrites', 'regwrite_owner', 'MEMBER')
          OR pg_catalog.pg_has_role('hq_regwrites', current_user, 'MEMBER')) THEN
    RAISE EXCEPTION 'hq_regwrites is a member of regwrite_owner or %; revoke that membership first', current_user;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hq_regwrites')
     AND pg_catalog.has_schema_privilege('hq_regwrites', 'regwrites', 'CREATE') THEN
    RAISE EXCEPTION 'hq_regwrites holds CREATE on schema regwrites; revoke it first';
  END IF;
END
$$;

SET LOCAL search_path = pg_catalog, public;

DO $$
DECLARE
  c_badges CONSTANT jsonb := '{"Blue": 4751, "Green": 4752, "Pink": 4753, "Yellow": 4754}'; -- BADGE_MAP
  c_join_caps CONSTANT jsonb := '{"3069": 4751, "3071": 4752, "3070": 4753, "3068": 4754}'; -- JOIN_CAPS
  v_ids int[];
  v_id int;
  v_cap record;
BEGIN
  SELECT array_agg((value)::int) INTO v_ids FROM jsonb_each_text(c_badges);
  IF v_ids IS NULL OR cardinality(v_ids) <> 4 THEN
    RAISE EXCEPTION 'BADGE_MAP must name exactly four teams';
  END IF;
  IF (SELECT count(DISTINCT x) FROM unnest(v_ids) x) <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'BADGE_MAP ids must be distinct';
  END IF;
  FOREACH v_id IN ARRAY v_ids LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public."Cosmetic" c
      WHERE c.id = v_id AND c.type = 'Badge' AND c."productId" IS NULL
    ) THEN
      RAISE EXCEPTION 'Cosmetic % is not an unsold Badge (missing, not type Badge, or has a productId)', v_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public."CosmeticShopItem" WHERE "cosmeticId" = v_id) THEN
      RAISE EXCEPTION 'Cosmetic % is sold in the cosmetic shop', v_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public."ItemDefinition" WHERE "cosmeticId" = v_id) THEN
      RAISE EXCEPTION 'Cosmetic % has an ItemDefinition (box or item content)', v_id;
    END IF;
  END LOOP;

  IF (SELECT count(*) FROM jsonb_each_text(c_join_caps)) <> 4 THEN
    RAISE EXCEPTION 'JOIN_CAPS must name exactly four join caps';
  END IF;
  IF (SELECT count(DISTINCT value) FROM jsonb_each_text(c_join_caps)) <> 4 THEN
    RAISE EXCEPTION 'JOIN_CAPS must map to four different badges';
  END IF;
  FOR v_cap IN SELECT (key)::int AS cap, (value)::int AS badge FROM jsonb_each_text(c_join_caps) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public."Cosmetic" c
      WHERE c.id = v_cap.cap
        AND c.type = 'ContentDecoration'
        AND c.data->>'event' = 'birthday2026'
        AND c.data->>'design' = 'basic'
        AND (c_badges->>(c.data->>'team'))::int = v_cap.badge
    ) THEN
      RAISE EXCEPTION 'Cosmetic % is not the birthday2026 basic join cap of the team whose badge is %', v_cap.cap, v_cap.badge;
    END IF;
  END LOOP;
END
$$;

-- Returns one row:
--   granted      1 when this call granted (or, dry, would grant) a badge, else 0
--   obtained_at  the stamped time when a live call granted it, else NULL
--   cosmetic_id  the team badge granted or that would be granted, else NULL
--   outcome      granted | would_grant | held (already holds one of the four) | ineligible (missing, banned or deleted)
--                | no_team (no join cap) | ambiguous_team (join caps of two teams)
-- * p_user_id must be a positive int, and p_dry true or false; anything else raises.
-- * Dry takes no lock and writes nothing.
-- * Live refuses a second live call in the same transaction (the lock below lasts until the transaction ends, so a
--   loop over many ids would fill the shared lock table), and refuses any isolation level but READ COMMITTED (each
--   check below must see what committed during the lock wait). It then takes the item-holder lock (class 0x49480001 =
--   ITEM_HOLDER_LOCK_CLASS in @civitai/shared/item-holder-lock, the lock the moderator grant paths take), waiting at
--   most 2s, and runs every check AFTER the lock, so a ban or a grant that lands during the wait is seen.
-- * One badge per person: holding any of the four, under any claimKey, means held.
-- * obtainedAt is UTC whatever the session TimeZone, truncated to the column's milliseconds.
-- * search_path is pg_catalog then pg_temp, and every table is schema-qualified, so a caller's TEMP table cannot
--   stand in for one.
CREATE OR REPLACE FUNCTION regwrites.hq_grant_survey_badge_v1(p_user_id int, p_dry boolean DEFAULT false)
RETURNS TABLE (granted int, obtained_at timestamp(3), cosmetic_id int, outcome text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '2s'
AS $fn$
DECLARE
  c_join_caps CONSTANT jsonb := '{"3069": 4751, "3071": 4752, "3070": 4753, "3068": 4754}'; -- JOIN_CAPS
  v_at timestamp(3) := date_trunc('milliseconds', now() AT TIME ZONE 'UTC');
  v_badges int[];
  v_n int;
BEGIN
  IF p_user_id IS NULL OR p_user_id < 1 THEN
    RAISE EXCEPTION 'hq_grant_survey_badge_v1: bad user id %', p_user_id;
  END IF;
  IF p_dry IS NULL THEN
    RAISE EXCEPTION 'hq_grant_survey_badge_v1: dry must be true or false';
  END IF;

  IF NOT p_dry THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_locks l
      WHERE l.pid = pg_catalog.pg_backend_pid() AND l.locktype = 'advisory' AND l.classid = 1229455361::oid
    ) THEN
      RAISE EXCEPTION 'hq_grant_survey_badge_v1: one live call per transaction';
    END IF;
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'hq_grant_survey_badge_v1: live calls need READ COMMITTED';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(1229455361, p_user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public."User" u
    WHERE u.id = p_user_id AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
  ) THEN
    RETURN QUERY SELECT 0, NULL::timestamp(3), NULL::int, 'ineligible'::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public."UserCosmetic" uc
    WHERE uc."userId" = p_user_id
      AND uc."cosmeticId" IN (SELECT (j.value)::int FROM jsonb_each_text(c_join_caps) j)
  ) THEN
    RETURN QUERY SELECT 0, NULL::timestamp(3), NULL::int, 'held'::text;
    RETURN;
  END IF;

  SELECT array_agg(DISTINCT (j.value)::int) INTO v_badges
  FROM public."UserCosmetic" uc
  JOIN jsonb_each_text(c_join_caps) j ON uc."cosmeticId" = (j.key)::int
  WHERE uc."userId" = p_user_id AND uc."claimKey" = 'claimed';

  IF v_badges IS NULL THEN
    RETURN QUERY SELECT 0, NULL::timestamp(3), NULL::int, 'no_team'::text;
    RETURN;
  END IF;
  IF cardinality(v_badges) > 1 THEN
    RETURN QUERY SELECT 0, NULL::timestamp(3), NULL::int, 'ambiguous_team'::text;
    RETURN;
  END IF;

  IF p_dry THEN
    RETURN QUERY SELECT 1, NULL::timestamp(3), v_badges[1], 'would_grant'::text;
    RETURN;
  END IF;

  INSERT INTO public."UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt")
  VALUES (p_user_id, v_badges[1], 'claimed', v_at)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  IF v_n = 1 THEN
    RETURN QUERY SELECT 1, v_at, v_badges[1], 'granted'::text;
  ELSE
    RETURN QUERY SELECT 0, NULL::timestamp(3), NULL::int, 'held'::text;
  END IF;
END
$fn$;

ALTER FUNCTION regwrites.hq_grant_survey_badge_v1(int, boolean) OWNER TO regwrite_owner;
REVOKE ALL ON FUNCTION regwrites.hq_grant_survey_badge_v1(int, boolean) FROM PUBLIC;

-- hq_regwrites is created outside this repo, after this file is applied; re-run this block once it exists, so the
-- grant itself is in git and reviewed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hq_regwrites') THEN
    GRANT EXECUTE ON FUNCTION regwrites.hq_grant_survey_badge_v1(int, boolean) TO hq_regwrites;
  END IF;
END
$$;

COMMIT;
