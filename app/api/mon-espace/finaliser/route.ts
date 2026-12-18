import { NextResponse } from "next/server";
import { getStripe, isStripeConfigured } from "@/lib/stripe";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { getAuthUser } from "@/lib/auth-server";
import { nbEcheances, TARIFS, type ModePaiement } from "@/lib/pricing";
import { planEcheances, echeancesAutorisees } from "@/lib/tarifs";
import { estEngage } from "@/lib/engagement";
import { envoyerMailsInscription } from "@/lib/payments";
import type { Adherent } from "@/lib/types";

export const runtime = "nodejs";

const MODES: ModePaiement[] = [
  "stripe_1x",
  "stripe_2x",
  "stripe_3x",
  "stripe_4x",
  "especes",
];

// Date + 1 mois, au format ISO (yyyy-mm-dd). Sert à la 2e échéance d'un dossier
// à tarif/durée libres (indépendant de la borne 30 juin de la saison).
function isoPlusUnMois(d: Date): string {
  const x = new Date(d);
  x.setMonth(x.getMonth() + 1);
  return x.toISOString().slice(0, 10);
}

// POST — finaliser le paiement d'un dossier EXISTANT (non payé), sans créer de
// doublon. L'adhérent peut re-choisir librement son mode. Échéancier calculé à
// partir d'aujourd'hui ; total figé conservé.
export async function POST(request: Request) {
  if (!isSupabaseConfigured()) {
    return NextResponse.json({ error: "Supabase non configuré." }, { status: 503 });
  }
  const user = await getAuthUser(request);
  if (!user) {
    return NextResponse.json({ error: "Non authentifié." }, { status: 401 });
  }

  let body: { adherentId?: string; mode_paiement?: ModePaiement };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Corps invalide." }, { status: 400 });
  }
  const adherentId = String(body.adherentId || "").trim();
  const mode = body.mode_paiement as ModePaiement;
  if (!adherentId) {
    return NextResponse.json({ error: "Dossier non précisé." }, { status: 400 });
  }
  if (!mode || !MODES.includes(mode)) {
    return NextResponse.json({ error: "Mode de paiement invalide." }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("adherents")
    .select("*")
    .eq("id", adherentId)
    .maybeSingle();
  if (error || !data) {
    return NextResponse.json({ error: "Dossier introuvable." }, { status: 404 });
  }
  const adherent = data as Adherent;

  // Sécurité : appartenance au compte connecté.
  if (adherent.titulaire_id !== user.id) {
    return NextResponse.json(
      { error: "Ce dossier n'appartient pas à votre compte." },
      { status: 403 },
    );
  }
  // Sécurité : on ne finalise QUE des dossiers non encore engagés.
  if (estEngage(adherent)) {
    return NextResponse.json(
      { error: "Ce dossier a déjà un paiement validé." },
      { status: 409 },
    );
  }

  // BASCULE depuis des ESPÈCES EN ATTENTE (rien d'encaissé) : on NE change PAS le
  // mode au clic. Il ne passera en carte qu'à la CONFIRMATION réelle du paiement
  // (recalculerEtatPaiement, à l'engagement). Un paiement abandonné laisse donc le
  // dossier en « espèces en attente », rien ne change. Cf. item 4.
  const switchEspeces =
    adherent.mode_paiement === "especes" && adherent.statut_paiement === "en_attente";

  // [026] Espèces DÉJÀ encaissées (cotisation) : le paiement à finaliser porte sur
  // le RESTE, jamais sur le total initial (sinon double paiement). On PRÉSERVE ces
  // versements espèces et on ne supprime que les anciennes tentatives carte.
  const fullCash = await supabase
    .from("paiements")
    .select("montant, statut, numero_echeance, stripe_payment_intent_id, changement_id")
    .eq("adherent_id", adherentId)
    .is("numero_echeance", null)
    .is("stripe_payment_intent_id", null)
    .eq("statut", "paye");
  const cashRows = (fullCash.error
    ? ((await supabase.from("paiements").select("montant, statut, numero_echeance, stripe_payment_intent_id").eq("adherent_id", adherentId).is("numero_echeance", null).is("stripe_payment_intent_id", null).eq("statut", "paye")).data ?? []).map((r) => ({ ...r, changement_id: null }))
    : (fullCash.data ?? [])) as Record<string, unknown>[];
  const cashCotisation = Math.round(cashRows.filter((r) => ((r.changement_id as string | null) ?? null) === null).reduce((s, r) => s + Number(r.montant || 0), 0) * 100) / 100;

  // Ardoise propre pour la CARTE uniquement : on retire les placeholders d'échéance
  // (numéro non null OU avec PaymentIntent), jamais les versements espèces.
  await supabase
    .from("paiements")
    .delete()
    .eq("adherent_id", adherentId)
    .or("numero_echeance.not.is.null,stripe_payment_intent_id.not.is.null");

  // ---------- Espèces : pas de Stripe ----------
  if (mode === "especes") {
    await supabase
      .from("adherents")
      .update({
        mode_paiement: "especes",
        statut_paiement: "en_attente",
        nb_echeances: 1,
        prochaine_echeance: null,
        stripe_payment_intent_id: null,
        stripe_setup_intent_id: null,
        derniere_erreur_stripe: null,
        derniere_erreur_code: null,
      })
      .eq("id", adherentId);
    // Mails de confirmation (adhérent + club), EXACTEMENT une fois (claim
    // atomique mail_inscription_envoye) — aligné sur l'inscription espèces
    // normale (POST /api/adherents). Erreur d'envoi loggée, pas silenciée.
    await envoyerMailsInscription(adherentId, {
      ...adherent,
      adherentId,
      mode_paiement: "especes",
    });
    return NextResponse.json({ intentType: "especes", adherentId });
  }

  // ---------- Carte / fractionné ----------
  if (!isStripeConfigured()) {
    return NextResponse.json({ error: "Paiement en ligne non configuré." }, { status: 503 });
  }
  const n = nbEcheances(mode);
  const now = new Date();
  // Dossier à tarif/durée libres : paiement borné à 1x/2x (jamais 3x/4x), et
  // échéancier indépendant de la borne 30 juin. Serveur AUTORITAIRE.
  const capLibre = adherent.tarif_libre === true;
  if (capLibre) {
    if (n > 2) {
      return NextResponse.json(
        { error: "Ce dossier autorise le paiement en 1 ou 2 fois uniquement." },
        { status: 400 },
      );
    }
  } else if (!echeancesAutorisees(now).includes(n)) {
    return NextResponse.json(
      { error: "Échéancier non disponible à cette période de la saison." },
      { status: 400 },
    );
  }

  // [026] Montant à régler = RESTE dû (total figé − espèces déjà encaissées). Si des
  // espèces ont déjà couvert tout ou partie, l'adhésion est réputée réglée en premier
  // (adhésion carte = 0) pour ne pas la re-prélever.
  const total = Math.round((Number(adherent.montant_total) - cashCotisation) * 100) / 100;
  if (total <= 0) {
    return NextResponse.json({ error: "Ce dossier est déjà soldé : aucun paiement à finaliser." }, { status: 409 });
  }
  const adhesion = cashCotisation > 0 ? 0 : adherent.nouveau_membre ? TARIFS.adhesion : 0;
  const fractionnable = Math.round((total - adhesion) * 100) / 100;
  const plan = planEcheances(fractionnable, adhesion, now, n);
  // Tarif libre en 2x : 2e échéance ~1 mois après, SANS dépasser la fin de la
  // période (au lieu de la borne 30 juin des dossiers standard).
  let dates = plan.dates;
  if (capLibre && n === 2 && adherent.date_fin) {
    let d2 = isoPlusUnMois(now);
    if (d2 > adherent.date_fin) d2 = adherent.date_fin;
    dates = [plan.dates[0], d2];
  }

  const stripe = getStripe();
  try {
    const customerId =
      adherent.stripe_customer_id ||
      (
        await stripe.customers.create({
          email: adherent.email,
          name: `${adherent.prenom} ${adherent.nom}`,
          metadata: { adherentId: adherent.id, saison: adherent.saison ?? "" },
        })
      ).id;

    // -------- Comptant (1x) --------
    if (n === 1) {
      const intent = await stripe.paymentIntents.create({
        amount: Math.round(total * 100),
        currency: "eur",
        customer: customerId,
        payment_method_types: ["card"],
        description: `Inscription ${adherent.saison} — ${adherent.prenom} ${adherent.nom}`,
        metadata: { adherentId: adherent.id, numero: "1", type: "comptant" },
      });
      await supabase
        .from("adherents")
        .update({
          mode_paiement: switchEspeces ? "especes" : mode,
          nb_echeances: 1,
          prochaine_echeance: null,
          statut_paiement: "en_attente",
          stripe_customer_id: customerId,
          stripe_payment_intent_id: intent.id,
          stripe_setup_intent_id: null,
          derniere_erreur_stripe: null,
          derniere_erreur_code: null,
        })
        .eq("id", adherentId);
      await supabase.from("paiements").insert({
        adherent_id: adherentId,
        stripe_payment_intent_id: intent.id,
        montant: total,
        statut: "en_attente",
        numero_echeance: 1,
        date_prevue: dates[0],
      });
      return NextResponse.json({
        intentType: "payment",
        clientSecret: intent.client_secret,
        adherentId,
        nbEcheances: 1,
        total,
        adhesion,
        premierPrelevement: total,
        dates,
        montants: plan.montants,
      });
    }

    // -------- Fractionné (2x/3x/4x) : enregistrement de la carte --------
    const setupIntent = await stripe.setupIntents.create({
      customer: customerId,
      usage: "off_session",
      payment_method_types: ["card"],
      metadata: { adherentId: adherent.id, echeances: String(n) },
    });
    await supabase
      .from("adherents")
      .update({
        mode_paiement: switchEspeces ? "especes" : mode,
        nb_echeances: n,
        prochaine_echeance: dates[1],
        statut_paiement: "en_attente",
        stripe_customer_id: customerId,
        stripe_setup_intent_id: setupIntent.id,
        stripe_payment_intent_id: null,
        derniere_erreur_stripe: null,
        derniere_erreur_code: null,
      })
      .eq("id", adherentId);
    return NextResponse.json({
      intentType: "setup",
      clientSecret: setupIntent.client_secret,
      adherentId,
      nbEcheances: n,
      total,
      adhesion,
      premierPrelevement: plan.premierPrelevement,
      dates,
      montants: plan.montants,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Erreur Stripe.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
