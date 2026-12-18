import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { isAdminRequest } from "@/lib/admin-guard";
import { etatAFinaliser, encaisserSurDossierAFinaliser } from "@/lib/payments";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

// GET — état pour l'écran « Encaisser des espèces » sur un dossier à finaliser :
// reste dû (total − espèces déjà encaissées), paiement carte en suspens ? ADMIN only.
export async function GET(request: Request, { params }: Ctx) {
  const { id } = await params;
  if (!isAdminRequest(request)) return NextResponse.json({ error: "Non autorisé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ error: "Supabase non configuré." }, { status: 503 });

  const supabase = getSupabaseAdmin();
  const etat = await etatAFinaliser(supabase, id);
  if (!etat.ok) return NextResponse.json({ error: etat.error }, { status: etat.status });
  const a = etat.adherent;
  return NextResponse.json({
    eligible: !a.annule_at && etat.resteDuCents > 0,
    resteDuCents: etat.resteDuCents,
    cashDejaCents: etat.cashCents,
    carteEnSuspens: !!a.stripe_payment_intent_id || !!a.stripe_setup_intent_id,
    modePaiement: a.mode_paiement,
  });
}

// POST — encaisse des espèces (parcours « paiement à finaliser »). Idempotent par
// versementId. { versementId, montant | tout, note, resteEnCarte }. Fail-closed.
export async function POST(request: Request, { params }: Ctx) {
  const { id } = await params;
  if (!isAdminRequest(request)) return NextResponse.json({ error: "Non autorisé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ error: "Supabase non configuré." }, { status: 503 });

  let body: { versementId?: string; montant?: number; tout?: boolean; note?: string; resteEnCarte?: boolean };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Corps invalide." }, { status: 400 }); }
  const versementId = String(body.versementId || "").trim();
  if (!versementId) return NextResponse.json({ error: "versementId requis." }, { status: 400 });

  const supabase = getSupabaseAdmin();
  const r = await encaisserSurDossierAFinaliser(supabase, {
    adherentId: id,
    versementId,
    montantEuros: Number(body.montant || 0),
    tout: body.tout === true,
    note: body.note ?? null,
    resteEnCarte: body.resteEnCarte === true,
  });
  if (!r.ok) return NextResponse.json({ error: r.error, aVerifier: r.aVerifier }, { status: r.status });
  return NextResponse.json({ ok: true, dejaTraite: !!r.dejaTraite, solde: r.solde, resteCents: r.resteCents, especesCents: r.especesCents, resteMode: r.resteMode });
}
