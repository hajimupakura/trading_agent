-- 2026-11-30 owner call: human-only Robinhood, whole-card claims, daily entry
-- control, and paced proposals/paper. No broker calls exist in these functions.
BEGIN;
ALTER TABLE public.position_manager_control ADD COLUMN IF NOT EXISTS entry_control jsonb NOT NULL DEFAULT '{}';
ALTER TABLE public.tg_tickets ADD COLUMN IF NOT EXISTS family_id uuid;
ALTER TABLE public.tg_tickets ADD COLUMN IF NOT EXISTS refresh_used_at timestamptz;
ALTER TABLE public.tg_tickets ADD COLUMN IF NOT EXISTS card_text text;
ALTER TABLE public.tg_tickets ADD COLUMN IF NOT EXISTS sent_at timestamptz;
ALTER TABLE public.tg_tickets ADD COLUMN IF NOT EXISTS expiry_notified boolean NOT NULL DEFAULT false;
ALTER TABLE public.tg_tickets ADD COLUMN IF NOT EXISTS expiry_edit_attempts integer NOT NULL DEFAULT 0;
-- Retire historic authorizations atomically before exposing the new claim/dispatch
-- functions. Do not spend future ticks editing the backlog of old Telegram cards.
UPDATE public.tg_tickets SET status = 'expired', expiry_notified = true, decided_at = now()
  WHERE kind = 'buy' AND status = 'proposed';
CREATE INDEX IF NOT EXISTS tg_ticket_family ON public.tg_tickets(family_id);
CREATE INDEX IF NOT EXISTS tg_ticket_pending ON public.tg_tickets(status, created_at) WHERE kind = 'buy';

CREATE TABLE public.tg_card_candidates (
  underlying text NOT NULL, side text NOT NULL CHECK (side IN ('call','put')),
  signal jsonb NOT NULL, generated_at timestamptz NOT NULL, confidence numeric NOT NULL,
  PRIMARY KEY (underlying, side)
);
ALTER TABLE public.tg_card_candidates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tg_card_candidates FROM anon, authenticated;
GRANT ALL ON public.tg_card_candidates TO service_role;
CREATE TABLE public.paper_entry_reservations (
  client_order_id text PRIMARY KEY, user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.paper_entry_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.paper_entry_reservations FROM anon, authenticated;
GRANT ALL ON public.paper_entry_reservations TO service_role;
-- Telegram redelivers an update when the webhook times out or errors. Each update
-- is processed at most once: a redelivered "Sell 1" must never sell again.
CREATE TABLE public.tg_updates (
  update_id bigint PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.tg_updates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tg_updates FROM anon, authenticated;
GRANT ALL ON public.tg_updates TO service_role;

-- Invoker functions: service-role only; callers cannot gain table privileges.
CREATE FUNCTION public.effective_entry_control() RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT CASE WHEN entry_control->>'day' = to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD')
    THEN entry_control ELSE jsonb_build_object('day',to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD'),'startMinute',585,'paused',false) END
  FROM position_manager_control WHERE id = true
$$;
CREATE FUNCTION public.set_entry_control(p_action text, p_minute integer DEFAULT NULL) RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE c jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-card-dispatch',0));
  PERFORM pg_advisory_xact_lock(hashtextextended('entry-control',0));
  c := effective_entry_control();
  IF c IS NULL THEN RAISE EXCEPTION 'control missing'; END IF;
  IF p_action = 'start' AND p_minute BETWEEN 570 AND 930 THEN c := jsonb_set(c,'{startMinute}',to_jsonb(p_minute));
  ELSIF p_action IN ('pause','resume') THEN c := jsonb_set(c,'{paused}',to_jsonb(p_action = 'pause'));
  ELSE RAISE EXCEPTION 'invalid control command'; END IF;
  IF p_action = 'resume' THEN c := jsonb_set(c,'{resumeAfter}',to_jsonb(extract(epoch FROM clock_timestamp())*1000)); END IF;
  UPDATE position_manager_control SET entry_control = c, updated_at = now() WHERE id = true;
  -- Resume is a new beginning: no waiting candidate is sent later.
  DELETE FROM tg_card_candidates;
END $$;

CREATE FUNCTION public.tg_claim_buy(p_id text, p_claim_token uuid) RETURNS SETOF public.tg_tickets LANGUAGE plpgsql SET search_path = public AS $$
DECLARE t tg_tickets;
BEGIN
  SELECT * INTO t FROM tg_tickets WHERE id::text = p_id AND kind = 'buy';
  IF NOT FOUND THEN RETURN; END IF;
  -- Global short lock also covers pre-migration siblings identified by message id.
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-buy-claims',0));
  SELECT * INTO t FROM tg_tickets WHERE id::text = p_id FOR UPDATE;
  IF t.status <> 'proposed' THEN RETURN; END IF;
  IF t.source = 'engine' AND t.family_id IS NULL AND t.tg_message_id IS NULL THEN RETURN; END IF;
  -- An uncertain placement cannot be bypassed with a newly typed ticket.
  IF EXISTS (SELECT 1 FROM tg_tickets x WHERE x.id <> t.id AND x.kind = 'buy' AND x.status = 'executing'
    AND x.payload->>'ticker' = t.payload->>'ticker') THEN RETURN; END IF;
  IF t.created_at <= now() - interval '15 minutes' THEN
    UPDATE tg_tickets x SET status = 'expired', decided_at = x.created_at + interval '15 minutes'
    WHERE x.status = 'proposed' AND (x.id = t.id OR (t.family_id IS NOT NULL AND x.family_id = t.family_id) OR (t.tg_message_id IS NOT NULL AND x.tg_message_id = t.tg_message_id));
    RETURN;
  END IF;
  -- All siblings are consumed before the winner is returned to the sole executor.
  IF EXISTS (SELECT 1 FROM tg_tickets x WHERE x.id <> t.id AND x.status IN ('executing','executed')
    AND ((t.family_id IS NOT NULL AND x.family_id = t.family_id) OR (t.tg_message_id IS NOT NULL AND x.tg_message_id = t.tg_message_id))) THEN RETURN; END IF;
  UPDATE tg_tickets x SET status = 'cancelled', decided_at = now()
  WHERE x.status = 'proposed' AND x.id <> t.id AND ((t.family_id IS NOT NULL AND x.family_id = t.family_id) OR (t.tg_message_id IS NOT NULL AND x.tg_message_id = t.tg_message_id));
  UPDATE tg_tickets SET status = 'executing', decided_at = now(), result = jsonb_build_object('claimToken', p_claim_token) WHERE id = t.id;
  RETURN QUERY SELECT * FROM tg_tickets WHERE id::text = p_id;
END $$;
CREATE FUNCTION public.tg_skip_family(p_id text) RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE t tg_tickets;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-buy-claims',0));
  SELECT * INTO t FROM tg_tickets WHERE id::text = p_id;
  UPDATE tg_tickets x SET status = 'skipped', decided_at = now() WHERE status = 'proposed'
    AND (x.id = t.id OR (t.family_id IS NOT NULL AND x.family_id = t.family_id) OR (t.tg_message_id IS NOT NULL AND x.tg_message_id = t.tg_message_id));
END $$;
CREATE FUNCTION public.tg_retry_buy(p_id text) RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-buy-claims',0));
  UPDATE tg_tickets SET status = 'proposed', result = NULL WHERE id::text = p_id AND status = 'failed'
    AND result->>'retryable' = 'true' AND NOT (result ? 'refId');
END $$;
CREATE FUNCTION public.tg_claim_sell(p_user uuid, p_payload jsonb, p_ref uuid) RETURNS SETOF public.tg_tickets LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-sell:' || (p_payload->>'occTicker'),0));
  IF EXISTS (SELECT 1 FROM tg_tickets WHERE kind = 'sell' AND payload->>'occTicker' = p_payload->>'occTicker'
    AND (status = 'executing' OR (status = 'executed' AND created_at > now() - interval '90 seconds'))) THEN RETURN; END IF;
  RETURN QUERY INSERT INTO tg_tickets(user_id,kind,source,status,payload,result,decided_at)
    VALUES(p_user,'sell','command','executing',p_payload,jsonb_build_object('refId', p_ref, 'reconciliationPending', true),now()) RETURNING *;
END $$;

CREATE FUNCTION public.tg_expire_cards() RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tg-buy-claims',0));
  UPDATE tg_tickets SET status = 'expired', decided_at = created_at + interval '15 minutes'
    WHERE kind = 'buy' AND status = 'proposed' AND created_at <= now() - interval '15 minutes';
  -- Backstop: a reserved card whose message was never delivered (e.g. the reservation
  -- reply was lost) is a phantom. Delivery happens within one tick, so after 2 minutes
  -- it must stop suppressing its name/side and pacing.
  UPDATE tg_tickets SET status = 'failed', decided_at = now(), result = jsonb_build_object('reason', 'delivery failed')
    WHERE kind = 'buy' AND status = 'proposed' AND sent_at IS NULL AND tg_message_id IS NULL
      AND created_at <= now() - interval '2 minutes';
  -- Backstop: a claim that never saved a broker reference never reached placement (the
  -- reference is saved, conditional on the claim, before any broker call). The webhook
  -- runs at most 60 s, so after 5 minutes the claim is dead: release it as retryable.
  UPDATE tg_tickets SET status = 'failed', result = result || jsonb_build_object('reason', 'stale claim released', 'retryable', true)
    WHERE kind = 'buy' AND status = 'executing' AND result ? 'claimToken' AND NOT (result ? 'refId')
      AND decided_at <= now() - interval '5 minutes';
  DELETE FROM tg_updates WHERE received_at < now() - interval '7 days';
END $$;

-- Called after all scans. Short global reservation prevents two dispatchers or
-- Refresh taps from racing the per-name or global pace. No network in transaction.
-- Cheap dispatcher preflight; matches tg_reserve_card's authoritative locked check.
CREATE FUNCTION public.tg_card_pace_open() RETURNS boolean LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT NOT EXISTS (SELECT 1 FROM tg_tickets WHERE source = 'engine' AND payload->>'underlying' <> 'SPX'
    AND (status <> 'failed' OR tg_message_id IS NOT NULL OR coalesce(result->>'reason','') NOT IN ('delivery failed','delivery link failed'))
    AND coalesce(sent_at,created_at) > now() - interval '10 minutes')
$$;
CREATE FUNCTION public.tg_reserve_card(p_user uuid, p_signal jsonb, p_options jsonb, p_refresh text DEFAULT NULL)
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
    AND coalesce(sent_at,created_at) > now() - interval '10 minutes') THEN RETURN; END IF;
  IF bypass THEN
    UPDATE tg_tickets x SET refresh_used_at = now() WHERE x.id = original.id OR (original.family_id IS NOT NULL AND x.family_id = original.family_id)
      OR (original.tg_message_id IS NOT NULL AND x.tg_message_id = original.tg_message_id);
  END IF;
  FOR opt IN SELECT * FROM jsonb_array_elements(p_options) LOOP
    RETURN QUERY INSERT INTO tg_tickets(user_id,kind,source,fingerprint,payload,family_id)
      VALUES(p_user,'buy','engine',sym || ':' || side_word, opt, fam) RETURNING *;
  END LOOP;
END $$;

-- p_window / p_max come from ENTRY_POLICY, the application policy constants.
CREATE FUNCTION public.reserve_paper_entry(p_user uuid, p_client text, p_window integer, p_max integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE n integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('paper-pace:' || p_user::text,0));
  IF EXISTS (SELECT 1 FROM paper_entry_reservations WHERE client_order_id = p_client) THEN
    RETURN jsonb_build_object('allowed',false,'duplicate',true,'count',0); END IF;
  SELECT count(*) INTO n FROM (
    SELECT client_order_id FROM paper_trade_orders WHERE user_id = p_user AND action = 'buy_to_open' AND status <> 'rejected'
      AND created_at > now() - make_interval(mins => p_window) AND underlying NOT IN ('SPX','SPY')
      AND coalesce(risk_snapshot->>'outsideBudget','false') <> 'true'
      AND coalesce(risk_snapshot->>'strategy','') <> 'convexity-swarm'
      AND coalesce(risk_snapshot->>'strategy','') NOT LIKE '%-kicker'
      AND coalesce(risk_snapshot->'dteTest'->>'role','') <> 'twin'
    UNION ALL
    SELECT r.client_order_id FROM paper_entry_reservations r WHERE r.user_id = p_user AND r.created_at > now() - make_interval(mins => p_window)
      AND NOT EXISTS (SELECT 1 FROM paper_trade_orders o WHERE o.client_order_id = r.client_order_id)
  ) counted;
  IF n >= p_max THEN RETURN jsonb_build_object('allowed',false,'count',n); END IF;
  INSERT INTO paper_entry_reservations(client_order_id,user_id) VALUES(p_client,p_user);
  RETURN jsonb_build_object('allowed',true,'count',n);
END $$;
CREATE FUNCTION public.entry_control_status(p_paper_window integer, p_card_window integer) RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE midnight timestamptz := date_trunc('day', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York';
  cards integer; paper integer; paced integer; next_card timestamptz;
BEGIN
  SELECT count(DISTINCT coalesce(family_id::text,tg_message_id::text)), max(coalesce(sent_at,created_at)) FILTER (WHERE payload->>'underlying' <> 'SPX') + make_interval(mins => p_card_window)
    INTO cards,next_card FROM tg_tickets WHERE source = 'engine' AND kind = 'buy' AND tg_message_id IS NOT NULL AND created_at >= midnight;
  SELECT count(*) INTO paper FROM paper_trade_orders WHERE action = 'buy_to_open' AND status <> 'rejected' AND created_at >= midnight;
  SELECT count(*) INTO paced FROM (
    SELECT client_order_id FROM paper_trade_orders WHERE action = 'buy_to_open' AND status <> 'rejected' AND created_at > now() - make_interval(mins => p_paper_window)
      AND underlying NOT IN ('SPX','SPY') AND coalesce(risk_snapshot->>'outsideBudget','false') <> 'true'
      AND coalesce(risk_snapshot->>'strategy','') <> 'convexity-swarm' AND coalesce(risk_snapshot->>'strategy','') NOT LIKE '%-kicker'
      AND coalesce(risk_snapshot->'dteTest'->>'role','') <> 'twin'
    UNION ALL SELECT client_order_id FROM paper_entry_reservations r WHERE created_at > now() - make_interval(mins => p_paper_window)
      AND NOT EXISTS (SELECT 1 FROM paper_trade_orders o WHERE o.client_order_id = r.client_order_id)
  ) counted;
  RETURN jsonb_build_object('control',effective_entry_control(),'cardsToday',cards,'paperToday',paper,'paperCount',paced,'cardNextAt',CASE WHEN next_card > now() THEN next_card ELSE NULL END);
END $$;

REVOKE ALL ON FUNCTION public.effective_entry_control(), public.set_entry_control(text,integer), public.tg_claim_buy(text,uuid), public.tg_skip_family(text), public.tg_retry_buy(text), public.tg_claim_sell(uuid,jsonb,uuid), public.tg_expire_cards(), public.tg_card_pace_open(), public.tg_reserve_card(uuid,jsonb,jsonb,text), public.reserve_paper_entry(uuid,text,integer,integer), public.entry_control_status(integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.effective_entry_control(), public.set_entry_control(text,integer), public.tg_claim_buy(text,uuid), public.tg_skip_family(text), public.tg_retry_buy(text), public.tg_claim_sell(uuid,jsonb,uuid), public.tg_expire_cards(), public.tg_card_pace_open(), public.tg_reserve_card(uuid,jsonb,jsonb,text), public.reserve_paper_entry(uuid,text,integer,integer), public.entry_control_status(integer,integer) TO service_role;
COMMIT;
