/**
 * Client Supabase ADMIN avec Service Role Key
 * Pour code backend Node.js et Socket.IO
 * ATTENTION: Contourne la Row Level Security
 * NE JAMAIS exposer cote client
 */

import { env } from "node:process";
import { createClient } from "@supabase/supabase-js";

export function createAdminClient() {
  if (typeof window !== "undefined") throw new Error("Server only");
  // Essayer SUPABASE_URL d'abord, puis fallback sur NEXT_PUBLIC_SUPABASE_URL
  const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRole = env.SUPABASE_SERVICE_ROLE_KEY;

  // ✅ Sécurise le build
  if (!url || !serviceRole) {
    console.error("❌ Variables d'environnement manquantes pour Supabase Admin:");
    console.error("  - SUPABASE_URL ou NEXT_PUBLIC_SUPABASE_URL:", url ? "✅" : "❌");
    console.error("  - SUPABASE_SERVICE_ROLE_KEY:", serviceRole ? "✅" : "❌");
    return null;
  }

  return createClient(url, serviceRole, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });
}


