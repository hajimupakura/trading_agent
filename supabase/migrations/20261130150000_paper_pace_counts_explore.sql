-- 2026-11-30 owner call: explore (outside-budget) primary equity entries count toward
-- the 2-per-20-minute paper pace. Twins, kickers, the convexity swarm and the index
-- sleeve (including the SPX delta arm) stay outside it. Same functions, one filter removed.
CREATE OR REPLACE FUNCTION public.reserve_paper_entry(p_user uuid, p_client text, p_window integer, p_max integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE n integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('paper-pace:' || p_user::text,0));
  IF EXISTS (SELECT 1 FROM paper_entry_reservations WHERE client_order_id = p_client) THEN
    RETURN jsonb_build_object('allowed',false,'duplicate',true,'count',0); END IF;
  SELECT count(*) INTO n FROM (
    SELECT client_order_id FROM paper_trade_orders WHERE user_id = p_user AND action = 'buy_to_open' AND status <> 'rejected'
      AND created_at > now() - make_interval(mins => p_window) AND underlying NOT IN ('SPX','SPY')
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

CREATE OR REPLACE FUNCTION public.entry_control_status(p_paper_window integer, p_card_window integer) RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE midnight timestamptz := date_trunc('day', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York';
  cards integer; paper integer; paced integer; next_card timestamptz;
BEGIN
  SELECT count(DISTINCT coalesce(family_id::text,tg_message_id::text)), max(coalesce(sent_at,created_at)) FILTER (WHERE payload->>'underlying' <> 'SPX') + make_interval(mins => p_card_window)
    INTO cards,next_card FROM tg_tickets WHERE source = 'engine' AND kind = 'buy' AND tg_message_id IS NOT NULL AND created_at >= midnight;
  SELECT count(*) INTO paper FROM paper_trade_orders WHERE action = 'buy_to_open' AND status <> 'rejected' AND created_at >= midnight;
  SELECT count(*) INTO paced FROM (
    SELECT client_order_id FROM paper_trade_orders WHERE action = 'buy_to_open' AND status <> 'rejected' AND created_at > now() - make_interval(mins => p_paper_window)
      AND underlying NOT IN ('SPX','SPY')
      AND coalesce(risk_snapshot->>'strategy','') <> 'convexity-swarm' AND coalesce(risk_snapshot->>'strategy','') NOT LIKE '%-kicker'
      AND coalesce(risk_snapshot->'dteTest'->>'role','') <> 'twin'
    UNION ALL SELECT client_order_id FROM paper_entry_reservations r WHERE created_at > now() - make_interval(mins => p_paper_window)
      AND NOT EXISTS (SELECT 1 FROM paper_trade_orders o WHERE o.client_order_id = r.client_order_id)
  ) counted;
  RETURN jsonb_build_object('control',effective_entry_control(),'cardsToday',cards,'paperToday',paper,'paperCount',paced,'cardNextAt',CASE WHEN next_card > now() THEN next_card ELSE NULL END);
END $$;

REVOKE ALL ON FUNCTION public.reserve_paper_entry(uuid,text,integer,integer), public.entry_control_status(integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_paper_entry(uuid,text,integer,integer), public.entry_control_status(integer,integer) TO service_role;
