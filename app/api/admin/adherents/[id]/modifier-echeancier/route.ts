import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { isAdminRequest } from "@/lib/admin-guard";
import { etatEcheancierCarte, modifierEcheancier, type ModifEcheancierParams } from "@/lib/payments";
import { partiesParis } from "@/lib/presence";
import { CONFIG_CLUB } from "@/lib/config-club";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

// « Demain » Europe/Paris (yyyy-mm-dd) en arithmétique calendaire (comme le décalage).
function demainParisISO(): string {
  const [y, m, d] = partiesParis(new Date()).iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// GET — état de l'échéancier carte (reste dû, échéances restantes, prélèvement en
// cours ?) pour l'écran « Modifier l'échéancier ». ADMIN only, fail-closed.
export async function GET(request: Request, { params }: Ctx) {
  const { id } = await params;
  if (!isAdminRequest(request)) return NextResponse.json({ error: "Non autorisé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ error: "Supabase non configuré." }, { status: 503 });

  const supabase = getSupabaseAdmin();
  const etat = await etatEcheancierCarte(supabase, id);
  if (!etat.ok) return NextResponse.json({ error: etat.error }, { status: etat.status });
  const estCarte = /^stripe_\d+x$/.test(etat.adherent.mode_paiement) || (etat.adherent.nb_echeances || 1) > 1;
  const modifiables = etat.restantes.filter((e) => e.modifiable);
  return NextResponse.json({
    eligible: estCarte && !etat.adherent.annule_at && modifiables.length > 0 && etat.enVol === 0,
    enVol: etat.enVol,
    resteDuCents: etat.resteDuCents,
    minCents: CONFIG_CLUB.paiement?.montantMinEcheanceCents ?? 50,
    restantes: etat.restantes.map((e) => ({ id: e.id, numero: e.numero, montantCents: e.montantCents, date: e.date, statut: e.statut, modifiable: e.modifiable })),
  });
}

// POST — applique l'opération (encaissement espèces + recalcul). Idempotent par
// actionId. Le serveur a le dernier mot sur tous les montants et dates.
export async function POST(request: Request, { params }: Ctx) {
  const { id } = await params;
  if (!isAdminRequest(request)) return NextResponse.json({ error: "Non autorisé." }, { status: 401 });
  if (!isSupabaseConfigured()) return NextResponse.json({ error: "Supabase non configuré." }, { status: 503 });

  let body: Partial<ModifEcheancierParams> & { personnalise?: { montantCents: number; date: string }[] };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Corps invalide." }, { status: 400 }); }

  const actionId = String(body.actionId || "").trim();
  if (!actionId) return NextResponse.json({ error: "actionId requis." }, { status: 400 });
  const mode = body.mode === "reduire" || body.mode === "personnalise" ? body.mode : "repartir";

  const supabase = getSupabaseAdmin();
  const r = await modifierEcheancier(supabase, {
    adherentId: id,
    actionId,
    montantEspecesEuros: Number(body.montantEspecesEuros || 0),
    note: body.note ?? null,
    motif: body.motif ?? null,
    mode,
    kGardees: body.kGardees,
    personnalise: body.personnalise,
    demainISO: demainParisISO(),
  });
  if (!r.ok) {
    return NextResponse.json(
      { error: r.error, aVerifier: r.aVerifier, proposeReduire: r.proposeReduire, maxEcheances: r.maxEcheances },
      { status: r.status },
    );
  }
  return NextResponse.json({ ok: true, dejaTraite: !!r.dejaTraite, solde: r.solde, calendrier: r.calendrier, resteCents: r.resteCents, especesCents: r.especesCents });
}
