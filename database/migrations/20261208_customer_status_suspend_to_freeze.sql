-- Customer status enum: rename 'suspend' -> 'freeze' (OSS FREEZE terminology).
-- Date: 2026-12-08
-- Scope: public.customers.status check constraint + existing rows.

BEGIN;

ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_status_check;

UPDATE public.customers SET status = 'freeze' WHERE status = 'suspend';

ALTER TABLE public.customers
  ADD CONSTRAINT customers_status_check
  CHECK (status IN ('prospect', 'active', 'freeze', 'inactive', 'terminated'));

COMMIT;
