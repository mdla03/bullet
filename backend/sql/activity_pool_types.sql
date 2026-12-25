-- Extend activity.type to cover pool operations.
--
-- 'fund'     = user deposited into the private pool
-- 'withdraw' = user withdrew from the private pool to their wallet
--
-- Apply in the Supabase SQL editor. Safe to re-run.
--
-- Deploy order: 1. this file, 2. dashboard_metrics.sql. Run both before the
-- code ships.

alter table public.activity
  drop constraint if exists activity_type_check;

alter table public.activity
  add constraint activity_type_check
  check (type in ('send', 'claim', 'fund', 'withdraw'));

-- One row per pool transaction per user, so a repeated POST cannot inflate the
-- pool counts. Send and claim rows are not covered.
create unique index if not exists activity_pool_tx_idx
  on public.activity (user_id, type, tx_hash)
  where type in ('fund', 'withdraw');
