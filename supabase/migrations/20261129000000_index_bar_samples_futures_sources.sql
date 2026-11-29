-- Overnight ES futures samples (2026-11-29). The overnight watch has written symbol 'ES'
-- rows with source 'yahoo' or 'massive' since 2026-11-19, but the source check only
-- allowed the two SPX sources, so every futures sample was rejected and the error was
-- never read: the night's range was always one price and the overnight ignition alert
-- could never fire. Allow the futures sources. Every other reader filters symbol = 'SPX'.
ALTER TABLE public.index_bar_samples DROP CONSTRAINT IF EXISTS index_bar_samples_source_check;
ALTER TABLE public.index_bar_samples ADD CONSTRAINT index_bar_samples_source_check
  CHECK (source IN ('underlying_asset', 'put_call_parity', 'yahoo', 'massive'));
COMMENT ON TABLE public.index_bar_samples IS
  'Server-only per-minute index samples: SPX spot derived from option-chain snapshots (underlying_asset, put_call_parity) and overnight ES futures samples (yahoo, massive).';
