-- CARD VOLUME CUT (owner call 2026-12-16: "cut the telegram card volume").
-- 12 sessions 12/01-12/16 delivered 16-27 cards a day (about 18 non-SPX) and none
-- were tapped. Non-SPX cards now need 30 minutes between them (was 10) and stop
-- at 5 a day (ET day; reserved and delivered cards count, failed deliveries do
-- not). SPX cards keep their own lane, unchanged. An owner-requested Refresh still
-- bypasses both, as it bypassed the old pace. Tap paths, claims and expiry are
-- untouched. CREATE OR REPLACE keeps the service_role-only grants.
BEGIN;

CREATE OR REPLACE FUNCTION public.tg_card_pace_open() RETURNS boolean LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT NOT EXISTS (SELECT 1 FROM tg_tickets WHERE source = 'engine' AND payload->>'underlying' <> 'SPX'
    AND (status <> 'failed' OR tg_message_id IS NOT NULL OR coalesce(result->>'reason','') NOT IN ('delivery failed','delivery link failed'))
    AND coalesce(sent_at,created_at) > now() - interval '30 minutes')
    AND (SELECT count(DISTINCT coalesce(family_id::text, id::text)) FROM tg_tickets WHERE source = 'engine' AND kind = 'buy' AND payload->>'underlying' <> 'SPX'
    AND (tg_message_id IS NOT NULL OR status IN ('proposed','executing'))
    AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York') < 5
$$;

CREATE OR REPLACE FUNCTION public.tg_reserve_card(p_user uuid, p_signal jsonb, p_options jsonb, p_refresh text DEFAULT NULL)
RETURNS SETOF public.tg_tickets LANGUAGE plpgsql SET search_path = public AS $$
DECLARE c jsonb; sym text := p_signal->'contract'->>'underlying'; side_word text := p_signal->'contract'->>'side';
  fam uuid := gen_random_uuid(); original tg_tickets; bypass boolean := false; opt jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-card-dispatch',0));
  c := effective_entry_control();
  IF c IS NULL OR NOT (c ? 'paused' AND c ? 'startMinute') OR (c->>'paused')::boolean
    OR extract(hour FROM now() AT TIME ZONE 'America/New_York')*60 + extract(minute FROM now() AT TIME ZONE 'America/New_York') < (c->>'startMinute')::integer THEN RETURN; END IF;
  IF to_timestamp((p_signal->>'generatedAt')::double precision/1000) < now() - interval '2 minutes'
    OR (c ? 'resumeAfter' AND (p_signal->>'generatedAt')::numeric < (c->>'resumeAfter')::numeric) THEN RETURN; END IF;
  PERFORM tg_expire_cards();
  IF p_refresh IS NOT NULL THEN
    SELECT * INTO original FROM tg_tickets WHERE id::text = p_refresh FOR UPDATE;
    IF NOT FOUND OR original.kind <> 'buy' OR original.status <> 'expired'
      OR original.payload->>'underlying' <> sym OR original.payload->>'side' <> side_word
      OR original.refresh_used_at IS NOT NULL THEN RETURN; END IF;
    bypass := original.refresh_used_at IS NULL;
  END IF;
  -- An expired original has decided_at = created_at + 15 minutes, so it and its
  -- siblings would suppress their own Refresh for another 20 minutes. Exclude
  -- ONLY that validated, unused original's family (including legacy message IDs).
  -- Every other card still suppresses, even when Refresh bypasses global pacing.
  IF EXISTS (SELECT 1 FROM tg_tickets x WHERE kind = 'buy' AND payload->>'underlying' = sym AND payload->>'side' = side_word
    AND NOT (bypass AND (x.id = original.id OR (original.family_id IS NOT NULL AND x.family_id IS NOT DISTINCT FROM original.family_id)
      OR (original.tg_message_id IS NOT NULL AND x.tg_message_id IS NOT DISTINCT FROM original.tg_message_id)))
    AND (status IN ('proposed','executing') OR (source = 'engine' AND (status IN ('executed','skipped','expired','cancelled') OR (status = 'failed' AND tg_message_id IS NOT NULL))
      AND coalesce(decided_at,created_at) > now() - interval '20 minutes'))) THEN RETURN; END IF;
  IF sym <> 'SPX' AND NOT bypass AND EXISTS (SELECT 1 FROM tg_tickets WHERE source = 'engine' AND payload->>'underlying' <> 'SPX'
    AND (status <> 'failed' OR tg_message_id IS NOT NULL OR coalesce(result->>'reason','') NOT IN ('delivery failed','delivery link failed'))
    AND coalesce(sent_at,created_at) > now() - interval '30 minutes') THEN RETURN; END IF;
  IF sym <> 'SPX' AND NOT bypass AND (SELECT count(DISTINCT coalesce(family_id::text, id::text)) FROM tg_tickets WHERE source = 'engine' AND kind = 'buy' AND payload->>'underlying' <> 'SPX'
    AND (tg_message_id IS NOT NULL OR status IN ('proposed','executing'))
    AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York') >= 5 THEN RETURN; END IF;
  IF bypass THEN
    UPDATE tg_tickets x SET refresh_used_at = now() WHERE x.id = original.id OR (original.family_id IS NOT NULL AND x.family_id = original.family_id)
      OR (original.tg_message_id IS NOT NULL AND x.tg_message_id = original.tg_message_id);
  END IF;
  FOR opt IN SELECT * FROM jsonb_array_elements(p_options) LOOP
    RETURN QUERY INSERT INTO tg_tickets(user_id,kind,source,fingerprint,payload,family_id)
      VALUES(p_user,'buy','engine',sym || ':' || side_word, opt, fam) RETURNING *;
  END LOOP;
END $$;

COMMIT;
