-- Worker bookkeeping: one row per consumer. Updated in the same transaction as the rollup upsert.
CREATE TABLE rollup_cursor (
  consumer   text PRIMARY KEY,
  last_id    text NOT NULL DEFAULT '0-0',
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON rollup_cursor TO gatekeeper_app;
