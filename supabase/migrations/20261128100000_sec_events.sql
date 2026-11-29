-- SEC EDGAR filings for the traded single names (2026-11-28). Feeds the record-only
-- earnings tag on paper entries (risk_snapshot.entryContext.earnings). Server-only:
-- RLS on with no policies, so only the service role reads or writes.
CREATE TABLE IF NOT EXISTS public.sec_events (
  accession text PRIMARY KEY,
  symbol text NOT NULL,
  category text NOT NULL CHECK (category IN ('E', 'K', 'Q', 'I', 'S', 'O', 'H')),
  form text NOT NULL,
  items text NOT NULL DEFAULT '',
  accepted_at timestamptz NOT NULL,
  filed date NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sec_events_symbol_accepted ON public.sec_events (symbol, accepted_at DESC);
COMMENT ON TABLE public.sec_events IS
  'EDGAR filings per symbol. category: E = 8-K item 2.02 (earnings), K = other 8-K, Q = 10-Q/10-K, I = Form 4, S = Form 144, O = offering, H = 13D/13G.';
ALTER TABLE public.sec_events ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.sec_event_refresh (
  symbol text PRIMARY KEY,
  refreshed_at timestamptz NOT NULL,
  ok boolean NOT NULL,
  error text,
  rows integer NOT NULL DEFAULT 0,
  last_ok_at timestamptz
);
COMMENT ON TABLE public.sec_event_refresh IS
  'Last EDGAR refresh attempt per symbol (refreshed_at, ok, error) and the last successful one (last_ok_at). The earnings tag reports data age from last_ok_at.';
ALTER TABLE public.sec_event_refresh ENABLE ROW LEVEL SECURITY;
