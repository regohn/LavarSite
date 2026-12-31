-- Delivery tab history and side-by-side copy (steps 1 to 3). The Delivery tab stays the main record.
-- Applied to project pylswvoyjebxvdlicqms as migration "deliveries_full_columns_and_compare_log" (2026-12-31).
alter table public.deliveries
  add column if not exists transaction_date timestamptz,
  add column if not exists gcash_trans_name text,
  add column if not exists gcash_trans_amount numeric,
  add column if not exists amount_mismatch_flag text,
  add column if not exists date_anomaly_flag text,
  add column if not exists old_receipt_flag text,
  add column if not exists created_date timestamptz,
  add column if not exists pos_amount numeric,
  add column if not exists pos_name text,
  add column if not exists delivered_no_request text,
  add column if not exists tool_name text;

-- one row per nightly compare run, so "3 clean days in a row" can be shown
create table if not exists public.delivery_compare_log (
  id bigserial primary key,
  run_at timestamptz not null default now(),
  day text not null,
  sheet_rows int, sb_rows int,
  missing int, extra int, different int,
  repaired boolean not null default false,
  clean boolean not null,
  secs numeric,
  details jsonb
);
alter table public.delivery_compare_log enable row level security;   -- no policies: only the service key (Apps Script) can read or write
