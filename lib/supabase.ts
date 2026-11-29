import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Supabase backend (Auth + Postgres + Storage).
 *
 * Credentials come ONLY from environment variables — never hardcode keys.
 *   NEXT_PUBLIC_SUPABASE_URL
 *   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY   (the publishable key, sb_publishable_…;
 *                                            the legacy anon JWT also works as a fallback
 *                                            via NEXT_PUBLIC_SUPABASE_ANON_KEY, but it
 *                                            retires in early 2027 — use the publishable key)
 *
 * When the variables are missing (e.g. before the project is created) the
 * app keeps working on browser localStorage and shows a "sign-in is being
 * set up" notice instead of crashing. See `supabase/schema.sql` for the
 * tables, row-level security and the Storage bucket the deploy needs.
 */

export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
export const SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
  "";

export const supabaseConfigured =
  SUPABASE_URL.startsWith("http") && SUPABASE_ANON_KEY.length > 0;

export const supabase: SupabaseClient | null = supabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;
