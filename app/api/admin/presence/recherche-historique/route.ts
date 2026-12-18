import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { isAdminRequest } from "@/lib/admin-guard";
import { saisonCourante } from "@/lib/saison";
import { chercherCandidats } from "@/lib/bilan-presence-server";

export const runtime = "nodejs";

// GET /api/admin/presence/recherche-historique?q=&saison= — autocomplétion de la
// recherche de l'Historique (dossiers + essais sans dossier). ADMIN only.
export async function GET(request: Request) {
  if (!isAdminRequest(request)) return NextResponse.json({ error: "Non autorisé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ candidats: [] });
  const sp = new URL(request.url).searchParams;
  const q = sp.get("q") || "";
  const saison = sp.get("saison") || saisonCourante(new Date());
  const candidats = await chercherCandidats(getSupabaseAdmin(), q, saison, false);
  return NextResponse.json({ candidats }, { headers: { "Cache-Control": "no-store" } });
}
