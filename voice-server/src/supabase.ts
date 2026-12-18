import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";

export function createSupabaseClients(config: AppConfig): {
  authenticated: SupabaseClient;
  service: SupabaseClient;
} {
  const common = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  };
  return {
    authenticated: createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, common),
    service: createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, common),
  };
}
