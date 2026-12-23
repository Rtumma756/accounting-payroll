-- =====================================================================
-- Accounting & Payroll — Supabase schema
-- ---------------------------------------------------------------------
-- Run this once in the Supabase Dashboard → SQL Editor (or
-- `supabase db push` if you use the CLI). It creates:
--   * one table per entity (profiles, customers, vendors, products,
--     accounts, employees, invoices, bills, expenses, transactions,
--     pay_runs, ledger_entries, attachments)
--   * row-level security so every user only ever sees their own rows
--   * the PRIVATE `attachments` Storage bucket + owner-only storage policies
--
-- Auth: enable Email auth in Dashboard → Authentication → Providers.
-- No email confirmation is required for the first version, but turning
-- "Confirm email" ON is recommended before inviting real users.
--
-- Env vars the Vercel deploy needs (NEVER commit real values):
--   NEXT_PUBLIC_SUPABASE_URL               e.g. https://xyzcompany.supabase.co
--   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY    the publishable key (sb_publishable_…;
--                                            the legacy anon JWT also works, but it
--                                            retires in early 2027 — use the publishable key)
-- =====================================================================

-- ---------- helpers ----------
create extension if not exists pgcrypto;

-- ---------- profiles (one row per user × company/personal) ----------
create table if not exists public.profiles (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null check (profile_key in ('company', 'personal')),
  details jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, profile_key)
);

-- ---------- customers ----------
create table if not exists public.customers (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  name text not null,
  email text not null default '',
  phone text not null default '',
  address text not null default '',
  primary key (user_id, profile_key, id)
);

-- ---------- vendors ----------
create table if not exists public.vendors (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  name text not null,
  email text not null default '',
  phone text not null default '',
  category text not null default '',
  primary key (user_id, profile_key, id)
);

-- ---------- products / services ----------
create table if not exists public.products (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  name text not null,
  description text not null default '',
  price numeric(12,2) not null default 0,
  taxable boolean not null default true,
  primary key (user_id, profile_key, id)
);

-- ---------- chart of accounts ----------
create table if not exists public.accounts (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  code text not null,
  name text not null,
  type text not null check (type in ('Asset', 'Liability', 'Equity', 'Income', 'Expense')),
  primary key (user_id, profile_key, id)
);

-- ---------- employees ----------
create table if not exists public.employees (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  name text not null,
  email text not null default '',
  role text not null default '',
  type text not null check (type in ('salary', 'hourly', 'contractor')),
  salary numeric(12,2) not null default 0,
  hourly_rate numeric(12,2) not null default 0,
  hours numeric(12,2) not null default 0,
  primary key (user_id, profile_key, id)
);

-- ---------- invoices (lines stored as JSONB) ----------
create table if not exists public.invoices (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  number text not null,
  customer_id text not null default '',
  date date not null,
  due_date date not null,
  lines jsonb not null default '[]'::jsonb,
  subtotal numeric(12,2) not null default 0,
  hst numeric(12,2) not null default 0,
  total numeric(12,2) not null default 0,
  status text not null check (status in ('Unpaid', 'Paid', 'Overdue')),
  source text,
  primary key (user_id, profile_key, id)
);

-- ---------- bills ----------
create table if not exists public.bills (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  number text not null,
  vendor_id text not null default '',
  date date not null,
  due_date date not null,
  description text not null default '',
  subtotal numeric(12,2) not null default 0,
  hst numeric(12,2) not null default 0,
  total numeric(12,2) not null default 0,
  status text not null check (status in ('Unpaid', 'Paid')),
  expense_account text not null default '',
  source text,
  primary key (user_id, profile_key, id)
);

-- ---------- expenses ----------
create table if not exists public.expenses (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  date date not null,
  description text not null default '',
  category text not null default '',
  amount numeric(12,2) not null default 0,
  account text not null default '',
  primary key (user_id, profile_key, id)
);

-- ---------- quick transactions ----------
create table if not exists public.transactions (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  date date not null,
  account text not null default '',
  description text not null default '',
  amount numeric(12,2) not null default 0,
  kind text not null check (kind in ('income', 'expense')),
  category text not null default '',
  source text,
  primary key (user_id, profile_key, id)
);

-- ---------- pay runs (stubs stored as JSONB) ----------
create table if not exists public.pay_runs (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  period text not null,
  date date not null,
  status text not null check (status in ('Draft', 'Review', 'Approved', 'Paid')),
  stubs jsonb not null default '[]'::jsonb,
  gross numeric(12,2) not null default 0,
  net numeric(12,2) not null default 0,
  primary key (user_id, profile_key, id)
);

-- ---------- general ledger ----------
create table if not exists public.ledger_entries (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  date date not null,
  description text not null default '',
  account text not null default '',
  debit numeric(12,2) not null default 0,
  credit numeric(12,2) not null default 0,
  ref text not null default '',
  primary key (user_id, profile_key, id)
);

-- ---------- attachments (metadata only — files live in Storage) ----------
create table if not exists public.attachments (
  user_id uuid not null references auth.users (id) on delete cascade,
  profile_key text not null,
  id text not null,
  owner_type text not null check (owner_type in ('invoice', 'bill')),
  owner_id text not null,
  name text not null,
  storage_path text,
  size_bytes integer,
  added_at date not null,
  ocr_text text,
  primary key (user_id, profile_key, id)
);
create index if not exists attachments_owner_idx
  on public.attachments (user_id, profile_key, owner_type, owner_id);

-- =====================================================================
-- Row-level security: a user only ever sees their own rows.
-- =====================================================================
alter table public.profiles enable row level security;
alter table public.customers enable row level security;
alter table public.vendors enable row level security;
alter table public.products enable row level security;
alter table public.accounts enable row level security;
alter table public.employees enable row level security;
alter table public.invoices enable row level security;
alter table public.bills enable row level security;
alter table public.expenses enable row level security;
alter table public.transactions enable row level security;
alter table public.pay_runs enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.attachments enable row level security;

-- One policy per table × operation, all with the same shape.
do $$
declare
  t text;
begin
  foreach t in array array[
    'profiles','customers','vendors','products','accounts','employees',
    'invoices','bills','expenses','transactions','pay_runs',
    'ledger_entries','attachments'
  ] loop
    execute format('drop policy if exists "own rows select" on public.%I', t);
    execute format('drop policy if exists "own rows insert" on public.%I', t);
    execute format('drop policy if exists "own rows update" on public.%I', t);
    execute format('drop policy if exists "own rows delete" on public.%I', t);
    execute format(
      'create policy "own rows select" on public.%I for select using (auth.uid() = user_id)', t);
    execute format(
      'create policy "own rows insert" on public.%I for insert with check (auth.uid() = user_id)', t);
    execute format(
      'create policy "own rows update" on public.%I for update using (auth.uid() = user_id)', t);
    execute format(
      'create policy "own rows delete" on public.%I for delete using (auth.uid() = user_id)', t);
  end loop;
end $$;

-- =====================================================================
-- Storage: `attachments` bucket (PRIVATE).
-- Files are stored at <user-id>/<profile>/<invoice|bill|expense>/<record-id>/<attachment-id>.jpg
-- (expense receipt photos use the same bucket/path shape; their
-- metadata rides in profiles.details, as the attachments table
-- above only allows owner_type invoice/bill.)
-- The app reads them back through time-limited signed URLs (7 days).
-- Reads AND writes are restricted to the signed-in owner of the path
-- prefix (<user-id>/...): no authenticated user can read another
-- user's attachments. The upsert below also forces the bucket private
-- even if it was created public through the dashboard.
-- NOTE: editing this file does NOT change the live Supabase project —
-- applying it there needs the account owner's explicit approval.
-- =====================================================================
insert into storage.buckets (id, name, public)
values ('attachments', 'attachments', false)
on conflict (id) do update set public = false;

drop policy if exists "attachments signed-in read" on storage.objects;
drop policy if exists "attachments owner read" on storage.objects;
create policy "attachments owner read" on storage.objects
  for select using (
    bucket_id = 'attachments'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );

drop policy if exists "attachments owner write" on storage.objects;
create policy "attachments owner write" on storage.objects
  for insert with check (
    bucket_id = 'attachments'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );

drop policy if exists "attachments owner update" on storage.objects;
create policy "attachments owner update" on storage.objects
  for update using (
    bucket_id = 'attachments'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  ) with check (
    bucket_id = 'attachments'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );

drop policy if exists "attachments owner delete" on storage.objects;
create policy "attachments owner delete" on storage.objects
  for delete using (
    bucket_id = 'attachments'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );

-- =====================================================================
-- Grants: RLS policies alone do NOT grant access. Without these, every
-- read/write from a signed-in user fails with "permission denied for
-- table <name>" (Postgres 42501) — which is what broke cloud sync on
-- Nov 28, 2026. Keep these in step with supabase/migrations/0001_grants.sql.
-- =====================================================================
grant usage on schema public to anon, authenticated;

grant select, insert, update, delete
  on all tables in schema public
  to anon, authenticated;

alter default privileges in schema public
  grant select, insert, update, delete on tables
  to anon, authenticated;

-- =====================================================================
-- Then run the migrations in order:
--   supabase/migrations/0001_grants.sql          (grants; also above)
--   supabase/migrations/0002_transactional_sync.sql
--     (books_versions + books_backups + save_books/clear_books RPC;
--      objects exist on the live project and deny anon, verified
--      Dec 23, 2026 by anonymous probe — exact live SQL unproven.
--      The client falls back to flagged legacy replace-per-table
--      sync only if the functions ever go missing.)
-- =====================================================================
