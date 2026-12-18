import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { hasRole } from "@/lib/admin-guard";
import { presenceActif } from "@/lib/presence";
import { saisonCourante } from "@/lib/saison";
import { construireBilanPresence } from "@/lib/bilan-presence";
import { chargerPresencesPersonne, construireSeances, enteteBilan, chargerFermetures } from "@/lib/bilan-presence-server";
import { toISODate } from "@/lib/planning";

export const runtime = "nodejs";
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function plageSaison(saison: string): { from: string; to: string } {
  const [a, b] = saison.split("-").map(Number);
  return { from: `${a}-09-01`, to: `${b}-08-31` };
}

// GET /api/coach/presence/bilan?dossier=|essai=&from=&to= — bilan d'assiduité en
// LECTURE SEULE pour le coach : AUCUN statut de paiement, montant, email, téléphone
// ni date de naissance (enteteBilan en mode coach). Fail-closed (coach OU admin).
export async function GET(request: Request) {
  if (!presenceActif()) return NextResponse.json({ error: "Module désactivé." }, { status: 404 });
  if (!hasRole(request, ["coach", "admin"])) return NextResponse.json({ error: "Accès refusé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ error: "Supabase non configuré." }, { status: 503 });

  const sp = new URL(request.url).searchParams;
  const dossierId = sp.get("dossier") || undefined;
  const essaiId = sp.get("essai") || undefined;
  if (!dossierId && !essaiId) return NextResponse.json({ error: "Personne non précisée." }, { status: 400 });
  const def = plageSaison(saisonCourante(new Date()));
  const from = ISO.test(sp.get("from") || "") ? sp.get("from")! : def.from;
  const to = ISO.test(sp.get("to") || "") ? sp.get("to")! : def.to;

  const supabase = getSupabaseAdmin();
  const tete = await enteteBilan(supabase, { dossierId, essaiId }, true); // pourCoach
  if (!tete.ok) return NextResponse.json({ error: "Personne introuvable." }, { status: 404 });

  const presences = await chargerPresencesPersonne(supabase, { dossierId, essaiId, from, to });
  const seances = await construireSeances(supabase, presences, tete.formuleDossier);
  const fermetures = await chargerFermetures(supabase);
  const bilan = construireBilanPresence(seances, { debut: from, fin: to }, {
    aujourdhui: toISODate(new Date()), fermetures, dateInscription: tete.dateInscription,
  });

  return NextResponse.json({ entete: tete.entete, periode: { from, to }, bilan }, { headers: { "Cache-Control": "no-store" } });
}
