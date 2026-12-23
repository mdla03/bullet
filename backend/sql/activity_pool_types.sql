-- Extend activity.type to cover pool operations.
--
-- 'fund'     = user deposited into the private pool
-- 'withdraw' = user withdrew from the private pool to their wallet
-- 'transact' = hidden-amount pool send (future UI; logged when it ships)
--
-- Apply in the Supabase SQL editor. Safe to re-run.

alter table public.activity
  drop constraint if exists activity_type_check;

alter table public.activity
  add constraint activity_type_check
  check (type in ('send', 'claim', 'fund', 'withdraw', 'transact'));
