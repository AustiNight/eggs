-- Migration 003: enable Row Level Security on all public tables.
-- Resolves Supabase "RLS Disabled in Public" security advisor errors.
-- Safe to run repeatedly. Apply via Supabase SQL Editor.
--
-- Access model: E.G.G.S. authenticates users with Clerk (NOT Supabase Auth),
-- and the Cloudflare Worker is the SOLE database client, connecting with the
-- SUPABASE_SERVICE_KEY. The service_role has the `bypassrls` attribute, so it
-- retains full access regardless of RLS. No browser/anon client ever touches
-- the database directly (the frontend only calls the Worker API).
--
-- Therefore the correct policy is DENY-BY-DEFAULT for anon/authenticated:
-- enable RLS with NO policies, which blocks the Data API (anon key) entirely
-- while the Worker (service_role) keeps working. Per-row authorization is
-- enforced in the Worker against the Clerk user id (user_id columns are Clerk
-- text ids like 'user_xxx', NOT auth.users UUIDs) — so auth.uid()-based RLS
-- policies would be dead code here and are intentionally omitted.

alter table users             enable row level security;
alter table events            enable row level security;
alter table dishes            enable row level security;
alter table ingredient_pool   enable row level security;
alter table shopping_plans    enable row level security;
alter table reconcile_records enable row level security;

-- Pin search_path on the trigger function to resolve the "Function Search Path
-- Mutable" advisor. now() resolves via pg_catalog (always implicitly searched),
-- so an empty search_path is safe. Recreating the function keeps the existing
-- events_updated_at trigger binding intact.
create or replace function update_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin new.updated_at = now(); return new; end;
$$;
