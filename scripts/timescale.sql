-- Enable TimescaleDB for the canonical database.
CREATE EXTENSION IF NOT EXISTS timescaledb;

-- Convert the candles table into a hypertable once it exists. This script runs
-- only on first container start; for an existing database run
--   SELECT create_hypertable('candles', 'ts', if_not_exists => TRUE);
-- after `pnpm db:migrate`.
DO $$
BEGIN
  IF to_regclass('public.candles') IS NOT NULL THEN
    PERFORM create_hypertable('candles', 'ts', if_not_exists => TRUE);
  END IF;
END
$$;
