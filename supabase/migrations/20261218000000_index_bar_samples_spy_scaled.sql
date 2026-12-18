-- SPX series gap repair (2026-12-18): minutes the per-minute sampler missed are filled
-- from SPY's 1-minute tape x the measured SPX/SPY ratio, tagged 'spy_scaled'.
alter table public.index_bar_samples drop constraint if exists index_bar_samples_source_check;
alter table public.index_bar_samples add constraint index_bar_samples_source_check
  check (source = any (array['underlying_asset','put_call_parity','yahoo','massive','spy_scaled']));
