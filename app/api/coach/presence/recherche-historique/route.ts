import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { hasRole } from "@/lib/admin-guard";
import { presenceActif } from "@/lib/presence";
import { saisonCourante } from "@/lib/saison";
import { chercherCandidats } from "@/lib/bilan-presence-server";

export const runtime = "nodejs";

// GET /api/coach/presence/recherche-historique?q=&saison= — autocomplétion coach
// (nom/prénom uniquement ; photos en data-URI ; aucune donnée sensible).
export async function GET(request: Request) {
  if (!presenceActif()) return NextResponse.json({ error: "Module désactivé." }, { status: 404 });
  if (!hasRole(request, ["coach", "admin"])) return NextResponse.json({ error: "Accès refusé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ candidats: [] });
  const sp = new URL(request.url).searchParams;
  const q = sp.get("q") || "";
  const saison = sp.get("saison") || saisonCourante(new Date());
  const candidats = await chercherCandidats(getSupabaseAdmin(), q, saison, true); // pourCoach
  return NextResponse.json({ candidats }, { headers: { "Cache-Control": "no-store" } });
}
