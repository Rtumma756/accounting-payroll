-- =====================================================================
-- Migration 0001 — grant table access to the app's roles
-- ---------------------------------------------------------------------
-- Run this once in the Supabase Dashboard → SQL Editor for project
-- accounting-payroll (kpofbmntpeostwwmlknd).
--
-- WHY: schema.sql created the tables and the row-level-security
-- policies, but never GRANTed anything to the `anon` / `authenticated`
-- roles. RLS policies alone do not grant access — without GRANTs every
-- read/write from a signed-in user fails with:
--   "permission denied for table profiles" (Postgres error 42501)
-- That is what broke cloud sync on Nov 28, 2026: sign-in worked, but
-- loading/saving any table was denied. This migration fixes it.
-- It is idempotent — safe to run more than once.
-- =====================================================================

grant usage on schema public to anon, authenticated;

grant select, insert, update, delete
  on all tables in schema public
  to anon, authenticated;

-- Same grants for tables created later (e.g. by future migrations).
alter default privileges in schema public
  grant select, insert, update, delete on tables
  to anon, authenticated;
