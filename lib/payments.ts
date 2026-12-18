import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin, exigerData } from "./supabase";
import { getStripe } from "./stripe";
import {
  sendAdherentConfirmation,
  sendAdminNotification,
  sendAdminAlertePaiement,
  sendAdminBascule,
  sendChangementFormuleAdherent,
} from "./email";
import { notifierSiDossierComplet } from "./dossier-complet";
import { notifierEchecPaiement } from "./echec-notify";
import { estMineur, type FormuleCle } from "./pricing";
import { cleVersDossier, labelFormuleCle, calculerSupplementStatut, changementActivable, diffDisciplines, phrasesChangementDisciplines } from "./changement-formule";
import { totalEncaisseEspeces, resteDuEspeces, versementValide, type VersementRow } from "./encaissement";
import { decalerDateMois, echeanceDecalable, validerNouvellesDates } from "./decalage-echeances";
import { modeRepartir, modeReduire, validerPersonnalise, maxEcheances, type LigneEcheancier } from "./echeancier-mixte";
import { CONFIG_CLUB } from "./config-club";
import { sendDecalageEcheances, sendEncaissementEcheancier, sendEncaissementAFinaliser } from "./email";
import { SITE_URL } from "./constants";
import type { Adherent, Paiement } from "./types";

// [025] Montant minimum d'une échéance carte (contrainte Stripe), paramétrable.
const MIN_ECHEANCE_CENTS = CONFIG_CLUB.paiement?.montantMinEcheanceCents ?? 50;

const round2money = (n: number) => Math.round(n * 100) / 100;

// [020] Lit les lignes de paiement d'un dossier avec les colonnes « versement
// espèces » (note/changement_id de la migration 020). TOLÉRANT : si la migration
// n'est pas encore appliquée, retombe sur les colonnes de base (changement_id
// traité comme null) — l'encaissement espèces multiple est alors simplement inerte.
async function lignesEspeces(
  supabase: SupabaseClient,
  adherentId: string,
): Promise<(VersementRow & { id: string })[]> {
  const full = await supabase
    .from("paiements")
    .select("id, montant, statut, numero_echeance, stripe_payment_intent_id, changement_id")
    .eq("adherent_id", adherentId);
  if (!full.error) return (full.data ?? []) as (VersementRow & { id: string })[];
  const base = exigerData(
    await supabase
      .from("paiements")
      .select("id, montant, statut, numero_echeance, stripe_payment_intent_id")
      .eq("adherent_id", adherentId),
    `lignesEspeces: ${adherentId}`,
  );
  return ((base ?? []) as Record<string, unknown>[]).map((r) => ({ ...r, changement_id: null })) as (VersementRow & { id: string })[];
}

/**
 * Envoie les mails d'inscription (confirmation adhérent + notification club)
 * EXACTEMENT UNE FOIS par dossier, quel que soit le nombre de chemins qui
 * déclenchent la finalisation.
 *
 * Claim atomique sur `mail_inscription_envoye` (update conditionnel false->true) :
 * une inscription carte est finalisée par DEUX chemins quasi simultanés —
 * /api/confirm-payment (client) ET le webhook Stripe (payment_intent.succeeded) —
 * et une double soumission est aussi possible. Postgres ne laisse qu'un seul
 * UPDATE gagner le passage false->true ; les autres matchent 0 ligne et sont
 * ignorés. Le flag est posé AVANT l'envoi (au plus une fois), comme les autres
 * relances idempotentes du projet.
 */
export async function envoyerMailsInscription(
  adherentId: string,
  mailData: Parameters<typeof sendAdherentConfirmation>[0],
): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { data: claimed } = await supabase
    .from("adherents")
    .update({ mail_inscription_envoye: true })
    .eq("id", adherentId)
    .eq("mail_inscription_envoye", false)
    .select("id")
    .maybeSingle();
  if (!claimed) return; // mails déjà envoyés pour cette inscription
  try {
    await Promise.all([
      sendAdherentConfirmation(mailData),
      sendAdminNotification(mailData),
    ]);
  } catch (e) {
    console.error("Email error (envoyerMailsInscription):", e);
  }
}

/**
 * Décision PURE (testable, sans I/O) : un encaissement CARTE COMPTANT (1x) est-il
 * réellement confirmé côté Stripe ET rattaché AU BON dossier ? Sert de garde à
 * markAdherentPaid (comptant) — on ne pose plus « payé » sur la confiance de
 * l'appelant. Trois conditions cumulatives :
 *   1) l'intent est bien encaissé (status === 'succeeded') ;
 *   2) le montant réellement reçu couvre EXACTEMENT le total attendu du dossier
 *      (amount_received en centimes === round(montant_total × 100)) ;
 *   3) l'intent est CELUI du dossier courant (rejette un PI orphelin / obsolète /
 *      parallèle qui n'est plus le stripe_payment_intent_id du dossier).
 */
export function encaissementComptantValide(params: {
  intentStatus: string;
  amountReceived: number; // centimes (intent.amount_received)
  montantTotal: number; // euros (adherent.montant_total)
  piId: string;
  piCourant: string | null; // adherent.stripe_payment_intent_id
}): boolean {
  const attendu = Math.round(Number(params.montantTotal || 0) * 100);
  return (
    params.intentStatus === "succeeded" &&
    attendu > 0 &&
    params.amountReceived === attendu &&
    !!params.piCourant &&
    params.piId === params.piCourant
  );
}

/**
 * Marque un adhérent comme payé (idempotent) et déclenche les emails
 * uniquement lors de la transition réelle vers « payé ».
 * Conservé pour le flux 1x simple (filet de sécurité).
 */
export async function markAdherentPaid(
  adherentId: string,
  paymentIntentId?: string,
): Promise<{ updated: boolean; adherent?: Adherent }> {
  const supabase = getSupabaseAdmin();

  const { data: current, error: readErr } = await supabase
    .from("adherents")
    .select("*")
    .eq("id", adherentId)
    .single();

  if (readErr || !current) return { updated: false };
  const adherent = current as Adherent;

  if (adherent.statut_paiement === "paye") {
    return { updated: false, adherent };
  }

  // Ne marquer "paye" QUE si le dossier est RÉELLEMENT soldé : comptant (≤ 1
  // échéance) OU fractionné dont TOUTES les échéances sont réglées. Un fractionné
  // partiel ne doit PAS être écrasé en "paye" (le statut doit refléter l'état
  // réel « en cours ») — sinon corruption (facture/ badges faussés). Le
  // prélèvement des échéances restantes n'est pas affecté (cron piloté par la
  // table paiements). Fixe la cause racine du filet webhook non matché.
  const nb = adherent.nb_echeances || 1;
  const reellementSolde = nb <= 1 || (adherent.echeances_payees ?? 0) >= nb;
  if (!reellementSolde) {
    // Paiement reçu hors table paiements sur un fractionné EN COURS : on trace
    // l'engagement + le PaymentIntent, SANS corrompre le statut ni envoyer les
    // mails d'inscription (ils partiront au bon moment via le flux échéances).
    if (paymentIntentId || !adherent.engage_at) {
      await supabase
        .from("adherents")
        .update({
          ...(paymentIntentId
            ? { stripe_payment_intent_id: paymentIntentId }
            : {}),
          ...(adherent.engage_at ? {} : { engage_at: new Date().toISOString() }),
        })
        .eq("id", adherentId);
    }
    return { updated: false, adherent };
  }

  // ── COMPTANT (1x) : NE PLUS faire confiance à l'appelant ──────────────────
  // Avant de poser « payé », on VÉRIFIE l'encaissement réel auprès de Stripe et
  // on enregistre l'encaissement PROPREMENT (ligne paiements → echeances_payees
  // reflète la réalité). Rend visible ce filet autrefois silencieux (log +
  // alerte admin). Le fractionné (nb>1) conserve EXACTEMENT le bloc d'origine
  // ci-dessous (aucune modification).
  if (nb <= 1) {
    const alerter = async (issue: string) => {
      try {
        await sendAdminAlertePaiement({
          prenom: adherent.prenom ?? "",
          nom: adherent.nom ?? "",
          adherentId,
          montant: Number(adherent.montant_total || 0),
          paymentIntentId: paymentIntentId ?? null,
          issue,
        });
      } catch (e) {
        console.error("[ALERTE PAIEMENT 1x] envoi mail admin échoué:", e);
      }
    };
    const rejeter = async (motif: string) => {
      console.error(
        `[ALERTE PAIEMENT 1x] REJET — adherent=${adherentId} pi=${paymentIntentId ?? "?"} : ${motif}`,
      );
      await alerter(`Rejeté — ${motif}`);
      return { updated: false, adherent } as const;
    };

    if (!paymentIntentId) return rejeter("aucun PaymentIntent fourni");
    if (paymentIntentId !== (adherent.stripe_payment_intent_id ?? null)) {
      return rejeter("PaymentIntent orphelin (≠ PI courant du dossier)");
    }

    let intent: Stripe.PaymentIntent;
    try {
      intent = await getStripe().paymentIntents.retrieve(paymentIntentId);
    } catch (e) {
      return rejeter(
        "retrieve PaymentIntent impossible : " +
          (e instanceof Error ? e.message : "erreur inconnue"),
      );
    }

    if (
      !encaissementComptantValide({
        intentStatus: intent.status,
        amountReceived: intent.amount_received ?? 0,
        montantTotal: Number(adherent.montant_total || 0),
        piId: paymentIntentId,
        piCourant: adherent.stripe_payment_intent_id ?? null,
      })
    ) {
      return rejeter(
        `encaissement non confirmé (status=${intent.status}, amount_received=${intent.amount_received ?? 0}, attendu=${Math.round(Number(adherent.montant_total || 0) * 100)})`,
      );
    }

    // Encaissement CONFIRMÉ par Stripe → enregistrement propre. On réutilise le
    // même chemin que le flux normal (ligne paiements → recalcul) : statut
    // « payé » ET echeances_payees=1 restent cohérents, et les mails partent une
    // seule fois via recalculerEtatPaiement/marquerEcheancePayee.
    const found = await marquerEcheancePayee(paymentIntentId);
    if (!found) {
      // Ligne paiements absente (ex. purgée par une re-finalisation) : on la
      // recrée pour refléter l'encaissement réel, puis recalcul.
      await supabase.from("paiements").insert({
        adherent_id: adherentId,
        stripe_payment_intent_id: paymentIntentId,
        montant: Number(adherent.montant_total || 0),
        statut: "paye",
        numero_echeance: 1,
        date_prevue: new Date().toISOString().slice(0, 10),
        date_paiement: new Date().toISOString(),
      });
      await recalculerEtatPaiement(adherentId);
    }

    console.error(
      `[ALERTE PAIEMENT 1x] MARQUÉ PAYÉ via filet — adherent=${adherentId} pi=${paymentIntentId} montant=${adherent.montant_total} (encaissement Stripe confirmé, ligne paiements ${found ? "mise à jour" : "recréée"})`,
    );
    await alerter(
      `Marqué payé via le filet webhook (encaissement Stripe confirmé — ligne paiements ${found ? "mise à jour" : "recréée"})`,
    );
    const { data: apres } = await supabase
      .from("adherents")
      .select("*")
      .eq("id", adherentId)
      .single();
    return { updated: true, adherent: (apres ?? adherent) as Adherent };
  }

  const { data: updated, error: updErr } = await supabase
    .from("adherents")
    .update({
      statut_paiement: "paye",
      ...(paymentIntentId ? { stripe_payment_intent_id: paymentIntentId } : {}),
      // Engagement figé une seule fois (filet du flux comptant 1x).
      ...(adherent.engage_at ? {} : { engage_at: new Date().toISOString() }),
    })
    .eq("id", adherentId)
    .select()
    .single();

  if (updErr) return { updated: false, adherent };

  await envoyerMailsInscription(adherentId, { ...adherent, adherentId });

  // Paiement engagé → le dossier est peut-être complet (docs déjà validés).
  await notifierSiDossierComplet(supabase, adherentId);

  return { updated: true, adherent: updated as Adherent };
}

/**
 * Recalcule l'état de paiement d'un adhérent à partir de ses échéances :
 * - echeances_payees = nombre d'échéances (numéro non nul) payées
 * - prochaine_echeance = prochaine date prévue non payée
 * - statut « payé » + emails quand toutes les échéances sont réglées.
 */
export async function recalculerEtatPaiement(adherentId: string, supabaseArg?: SupabaseClient) {
  const supabase = supabaseArg ?? getSupabaseAdmin();
  const { data: a, error: aErr } = await supabase
    .from("adherents")
    .select("*")
    .eq("id", adherentId)
    .single();
  // Une requête EN ÉCHEC ne vaut jamais « introuvable » : on remonte (sinon on
  // n'aurait pas recalculé echeances_payees/statut sans le moindre signal).
  if (aErr) throw new Error(`recalculerEtatPaiement: lecture adhérent ${adherentId}: ${aErr.message}`);
  if (!a) return;
  const adherent = a as Adherent;

  // CRITIQUE : `paiements ?? []` sur une requête EN ÉCHEC donnerait 0 échéance
  // payée → statut/echeances_payees remis à zéro à tort. exigerData lève d'abord.
  const paiements = exigerData(
    await supabase
      .from("paiements")
      .select("montant, statut, numero_echeance, date_prevue")
      .eq("adherent_id", adherentId),
    `recalculerEtatPaiement: échéances ${adherentId}`,
  );
  const rows = (paiements ?? []) as Pick<
    Paiement,
    "montant" | "statut" | "numero_echeance" | "date_prevue"
  >[];

  const echeancesPayees = rows.filter(
    (r) => r.numero_echeance != null && r.statut === "paye",
  ).length;
  // Prochaine échéance = la plus proche encore À PRÉLEVER (jamais une ligne annulée
  // ou remboursée : sinon un échéancier soldé en espèces afficherait une date morte).
  const prochaine =
    rows
      .filter(
        (r) =>
          r.numero_echeance != null &&
          ["en_attente", "en_cours", "echec"].includes(r.statut as string) &&
          r.date_prevue,
      )
      .map((r) => r.date_prevue as string)
      .sort()[0] ?? null;

  // [025] Dossier MIXTE (carte + espèces) : une partie du reste peut être réglée en
  // espèces (lignes cash, numéro null), ce qui réduit/éteint l'échéancier carte. Le
  // « soldé » tient compte de (carte encaissée + espèces de la cotisation).
  const cashRowsAll = await lignesEspeces(supabase, adherentId);
  const cashCotisationEuros = totalEncaisseEspeces(cashRowsAll, { changementId: null });
  const cartePayeEuros = rows.filter((r) => r.numero_echeance != null && r.statut === "paye").reduce((s, r) => s + Number(r.montant || 0), 0);
  const totalEuros = Number(adherent.montant_total || 0);
  const completCarte =
    echeancesPayees >= (adherent.nb_echeances || 1) ||
    (totalEuros > 0 && Math.round((cartePayeEuros + cashCotisationEuros) * 100) >= Math.round(totalEuros * 100));
  const complet = completCarte;
  // [BUG échec figé] Le statut d'échec est DÉRIVÉ des lignes réelles, jamais d'un
  // drapeau qui survit à la régularisation : 'echec_paiement' SI ET SEULEMENT SI au
  // moins une échéance est réellement en statut 'echec'. Ne concerne que les
  // dossiers à échéances numérotées (carte/fractionné), pas les espèces/comptant 1x.
  const hasEcheances = rows.some((r) => r.numero_echeance != null);
  const aEchecReel = rows.some((r) => r.numero_echeance != null && r.statut === "echec");
  // Inscription confirmée dès la 1ère échéance réglée (welcome email).
  const premierPaiement = (adherent.echeances_payees || 0) < 1 && echeancesPayees >= 1;
  // Dossier "engagé" dès la 1re échéance payée → on fige engage_at une seule fois.
  const devientEngage = echeancesPayees >= 1 && !adherent.engage_at;

  // BASCULE espèces → carte : le mode n'était PAS changé au clic (cf. finaliser).
  // Il passe en carte UNIQUEMENT ici, quand un encaissement carte réel engage le
  // dossier. Une inscription espèces n'engage jamais par échéance payée (la
  // confirmation espèces passe par confirme_especes), donc mode==especes +
  // devientEngage = c'est forcément un paiement carte confirmé.
  const nbCarte = adherent.nb_echeances || 1;
  const modeCarte = `stripe_${nbCarte}x` as Adherent["mode_paiement"];
  const bascule = devientEngage && adherent.mode_paiement === "especes";
  // FILET : espèces DÉJÀ confirmées ET carte encaissée → anomalie à arbitrer
  // (aucun remboursement auto), dossier « à vérifier » + alerte admin.
  const doubleEncaissement = bascule && adherent.statut_paiement === "confirme_especes";

  // [020] ENCAISSEMENT ESPÈCES de la COTISATION, possiblement en PLUSIEURS FOIS.
  // Versements = lignes cash (numéro null, sans carte) NON rattachées à un
  // supplément (changement_id null). SEUL écrivain du statut dérivé : soldé
  // (total encaissé >= montant_total) → confirme_especes ; sinon en_attente
  // (orange). Le total est TOUJOURS recalculé depuis les lignes (jamais stocké).
  const estEspeces = adherent.mode_paiement === "especes" && !bascule;
  let especesSolde = false;
  let especesPartielEnAttente = false;
  if (estEspeces) {
    const cotisationEncaisse = cashCotisationEuros; // déjà calculé (lignes cash)
    const total = totalEuros;
    especesSolde = total > 0 && Math.round(cotisationEncaisse * 100) >= Math.round(total * 100);
    // Revert (ex. suppression d'un versement) : était confirmé mais ne couvre plus.
    especesPartielEnAttente = !especesSolde && adherent.statut_paiement === "confirme_especes";
  }
  // Engage figé une seule fois quand les espèces sont soldées (comme aujourd'hui).
  const especesDevientEngage = especesSolde && !adherent.engage_at;
  // [025] Dossier CARTE engagé dès qu'un euro est reçu (carte OU espèces) : un
  // dossier soldé en espèces sans échéance carte payée doit quand même être engagé.
  const carteDevientEngage = !estEspeces && hasEcheances && !bascule && !adherent.engage_at && (echeancesPayees >= 1 || cashCotisationEuros > 0);

  // [025] Nombre d'échéances RÉEL du plan carte (payées + restantes, hors annulées/
  // remboursées) : après une réduction (ex. 4 → 2), l'en-tête « Carte, N fois » et le
  // compteur « X/N » suivent. On ne touche jamais un dossier annulé (plan historique).
  const nbReelCarte = rows.filter((r) => r.numero_echeance != null && r.statut !== "annule" && r.statut !== "rembourse").length;
  const majNbEcheances = hasEcheances && !adherent.annule_at && nbReelCarte >= 1 && nbReelCarte !== (adherent.nb_echeances || 0);

  await supabase
    .from("adherents")
    .update({
      echeances_payees: echeancesPayees,
      prochaine_echeance: prochaine,
      ...(devientEngage || especesDevientEngage || carteDevientEngage ? { engage_at: new Date().toISOString() } : {}),
      ...(majNbEcheances ? { nb_echeances: nbReelCarte } : {}),
      ...(bascule ? { mode_paiement: modeCarte } : {}),
      ...(doubleEncaissement ? { paiement_a_verifier: true } : {}),
      // Statut carte/fractionné DÉRIVÉ des échéances (hors espèces et hors anomalie
      // double encaissement) : échec réel → 'echec_paiement' (on conserve l'erreur) ;
      // sinon soldé → 'paye', ou en cours → 'en_attente' (efface l'erreur résiduelle).
      ...(!estEspeces && !doubleEncaissement && hasEcheances
        ? aEchecReel
          ? { statut_paiement: "echec_paiement" }
          : {
              statut_paiement: complet ? "paye" : "en_attente",
              derniere_erreur_stripe: null,
              derniere_erreur_code: null,
            }
        : {}),
      ...(especesSolde ? { statut_paiement: "confirme_especes" } : {}),
      ...(especesPartielEnAttente ? { statut_paiement: "en_attente" } : {}),
    })
    .eq("id", adherentId);

  // Information du club après une bascule effective (un seul passage : devientEngage).
  if (bascule) {
    const montant = Number(adherent.montant_total || 0);
    if (doubleEncaissement) {
      console.error(
        `[BASCULE ESPÈCES→CARTE] DOUBLE ENCAISSEMENT — adherent=${adherentId} : espèces confirmées ET carte encaissée (${montant} €). Dossier passé « à vérifier », AUCUN remboursement auto.`,
      );
      try {
        await sendAdminAlertePaiement({
          prenom: adherent.prenom ?? "",
          nom: adherent.nom ?? "",
          adherentId,
          montant,
          paymentIntentId: adherent.stripe_payment_intent_id ?? null,
          issue: `À VÉRIFIER — espèces confirmées (${montant} €) ET carte encaissée (${montant} €). Aucun remboursement automatique : arbitrage manuel requis.`,
        });
      } catch (e) {
        console.error("[BASCULE] alerte double encaissement échouée:", e);
      }
    } else {
      try {
        await sendAdminBascule({
          prenom: adherent.prenom ?? "",
          nom: adherent.nom ?? "",
          adherentId,
          nbEcheances: nbCarte,
        });
      } catch (e) {
        console.error("[BASCULE] email club échoué:", e);
      }
    }
  }

  if (premierPaiement) {
    const echeances = rows
      .filter((r) => r.numero_echeance != null && r.date_prevue)
      .sort((a, b) => (a.numero_echeance ?? 0) - (b.numero_echeance ?? 0))
      .map((r) => ({
        numero: r.numero_echeance as number,
        date: r.date_prevue as string,
        montant: Number(r.montant || 0),
      }));
    await envoyerMailsInscription(adherentId, { ...adherent, adherentId, echeances });
  }

  // 1re échéance / solde → le dossier est peut-être complet (docs déjà validés).
  if (devientEngage || complet) {
    await notifierSiDossierComplet(supabase, adherentId);
  }

  // [018] Supplément « changement de formule » : SEUL écrivain du cache
  // adherents.supplement_statut, et activation (cas b carte, option B) des
  // changements dont le supplément vient d'être encaissé. Dérivé de la réalité
  // (changements_formule + paiements). Tolérant si la table n'existe pas encore.
  await recalculerSupplement(supabase, adherentId);
}

/**
 * Recalcule le cache adherents.supplement_statut depuis la réalité et active les
 * changements « cas b carte » (option B) dont le supplément est encaissé : au
 * moment où la carte est confirmée, on bascule la formule, on régénère/marque la
 * fiche à re-signer (mécanisme existant) et on informe l'adhérent. SEUL endroit
 * qui écrit supplement_statut. No-op si la table 018 n'est pas encore migrée.
 */
export async function recalculerSupplement(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  adherentId: string,
): Promise<void> {
  const { data: changements, error } = await supabase
    .from("changements_formule")
    .select("id, ancienne_formule, nouvelle_formule, montant_cents, mode_reglement, statut, paiement_id, signature_requise")
    .eq("dossier_id", adherentId);
  if (error || !changements) return; // table absente (pré-migration) → no-op

  // Paiements « supplément » (numero_echeance null) du dossier. [020] On lit AUSSI
  // montant + changement_id (tolérant pré-migration) pour sommer les versements
  // espèces en plusieurs fois rattachés à chaque changement.
  const supFull = await supabase
    .from("paiements")
    .select("id, statut, montant, changement_id")
    .eq("adherent_id", adherentId)
    .is("numero_echeance", null);
  const supRows: { id: string; statut: string; montant: number; changement_id: string | null }[] =
    supFull.error
      ? (((await supabase.from("paiements").select("id, statut, montant").eq("adherent_id", adherentId).is("numero_echeance", null)).data ?? []) as Record<string, unknown>[]).map(
          (p) => ({ id: p.id as string, statut: p.statut as string, montant: Number(p.montant || 0), changement_id: null }),
        )
      : ((supFull.data ?? []) as Record<string, unknown>[]).map((p) => ({ id: p.id as string, statut: p.statut as string, montant: Number(p.montant || 0), changement_id: (p.changement_id as string | null) ?? null }));
  const statutPaie = new Map(supRows.map((p) => [p.id, p.statut]));
  const paieStatut = (id: string | null) => (id ? statutPaie.get(id) ?? null : null);
  // Total encaissé (centimes) pour le supplément d'un changement : versements
  // rattachés (changement_id) + éventuelle ligne historique liée (paiement_id).
  const encaisseCentsPour = (ch: { id: string; paiement_id: string | null }) => {
    let c = 0;
    for (const p of supRows) {
      if (p.statut !== "paye") continue;
      if (p.changement_id === ch.id || (p.changement_id == null && p.id === ch.paiement_id)) {
        c += Math.round(p.montant * 100);
      }
    }
    return c;
  };

  // 1) Activation (cas b carte) : supplément encaissé → bascule formule + fiche à re-signer.
  for (const ch of changements) {
    if (!changementActivable({ statut: ch.statut as string | null, mode_reglement: ch.mode_reglement as string | null, paiementStatut: paieStatut(ch.paiement_id as string | null) })) continue;
    const cible = cleVersDossier(ch.nouvelle_formule as FormuleCle);
    await supabase
      .from("adherents")
      .update({ package: cible.package, option_prepa_physique: cible.option_prepa_physique, fiche_a_resigner: true })
      .eq("id", adherentId);
    await supabase.from("changements_formule").update({ statut: "actif" }).eq("id", ch.id);
    ch.statut = "actif"; // reflète pour le calcul du cache ci-dessous
    // Email de confirmation chaleureux (best-effort).
    try {
      const { data: a } = await supabase.from("adherents").select("prenom, nom, email, date_naissance").eq("id", adherentId).maybeSingle();
      if (a?.email) {
        await sendChangementFormuleAdherent({
          email: a.email as string,
          prenom: (a.prenom as string) ?? "",
          mineur: estMineur(a.date_naissance as string),
          ancienneFormule: labelFormuleCle(ch.ancienne_formule as FormuleCle),
          nouvelleFormule: labelFormuleCle(ch.nouvelle_formule as FormuleCle),
          montantEuros: Math.max(0, (ch.montant_cents as number) ?? 0) / 100,
          mode: "carte",
          phrases: phrasesChangementDisciplines(diffDisciplines(ch.ancienne_formule as FormuleCle, ch.nouvelle_formule as FormuleCle)),
          signatureRequise: true,
        });
      }
    } catch (e) {
      console.error("[CHANGEMENT FORMULE] email adhérent (activation carte) échoué:", adherentId, e);
    }
  }

  // 2) Cache supplement_statut dérivé des changements ACTIFS non encore SOLDÉS.
  const cible = calculerSupplementStatut(
    changements.map((ch) => ({
      statut: ch.statut as string | null,
      mode_reglement: ch.mode_reglement as string | null,
      montant_cents: ch.montant_cents as number | null,
      encaisseCents: encaisseCentsPour({ id: ch.id as string, paiement_id: (ch.paiement_id as string | null) ?? null }),
    })),
  );
  await supabase.from("adherents").update({ supplement_statut: cible }).eq("id", adherentId);
}

// [020] Total encaissé en espèces de la COTISATION par dossier (changement_id
// null). Tolérant pré-migration (→ colonnes de base). Sert au « reste dû » du
// tableau de bord (montant_total - encaissé).
export async function chargerEncaisseEspecesParDossier(
  supabase: SupabaseClient,
  ids: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!ids.length) return out;
  const full = await supabase
    .from("paiements")
    .select("adherent_id, montant, statut, numero_echeance, stripe_payment_intent_id, changement_id")
    .in("adherent_id", ids)
    .is("numero_echeance", null)
    .is("stripe_payment_intent_id", null)
    .eq("statut", "paye");
  const rows = full.error
    ? ((await supabase
        .from("paiements")
        .select("adherent_id, montant, statut, numero_echeance, stripe_payment_intent_id")
        .in("adherent_id", ids)
        .is("numero_echeance", null)
        .is("stripe_payment_intent_id", null)
        .eq("statut", "paye")).data ?? []).map((r) => ({ ...r, changement_id: null }))
    : (full.data ?? []);
  for (const r of rows as Record<string, unknown>[]) {
    if (((r.changement_id as string | null) ?? null) !== null) continue; // rattaché à un supplément
    const k = r.adherent_id as string;
    out.set(k, round2money((out.get(k) ?? 0) + Number(r.montant || 0)));
  }
  return out;
}

export type EncaissementCible = {
  du: number; // montant total dû (€)
  encaisse: number; // déjà encaissé (€)
  reste: number; // reste dû (€)
};

// [020] Lit la cible d'encaissement espèces (cotisation ou supplément) : montant
// dû, déjà encaissé, reste dû. Source unique réutilisée par l'API (récap avant/
// après) et par la validation du plafond serveur.
export async function cibleEncaissementEspeces(
  supabase: SupabaseClient,
  adherentId: string,
  changementId: string | null,
): Promise<{ ok: true; cible: EncaissementCible; chPaiementId: string | null } | { ok: false; status: number; error: string }> {
  const adherent = exigerData(
    await supabase.from("adherents").select("montant_total").eq("id", adherentId).maybeSingle(),
    "encaissement espèces: lecture adhérent",
  );
  if (!adherent) return { ok: false, status: 404, error: "Dossier introuvable." };

  const rows = await lignesEspeces(supabase, adherentId);

  if (changementId) {
    const ch = exigerData(
      await supabase
        .from("changements_formule")
        .select("id, montant_cents, statut, paiement_id")
        .eq("id", changementId)
        .eq("dossier_id", adherentId)
        .maybeSingle(),
      "encaissement espèces: lecture changement",
    );
    if (!ch) return { ok: false, status: 404, error: "Supplément introuvable." };
    if (ch.statut !== "actif") return { ok: false, status: 409, error: "Ce supplément n'est plus à régler." };
    const du = round2money(Math.max(0, Number(ch.montant_cents || 0)) / 100);
    // Encaissé du supplément = versements rattachés (changement_id) + ligne liée (paiement_id).
    let encaisse = 0;
    for (const r of rows) {
      if (r.statut !== "paye" || r.numero_echeance != null || r.stripe_payment_intent_id) continue;
      if (r.changement_id === ch.id || (r.changement_id == null && r.id === ch.paiement_id)) {
        encaisse += Number(r.montant || 0);
      }
    }
    encaisse = round2money(encaisse);
    return { ok: true, cible: { du, encaisse, reste: resteDuEspeces(du, encaisse) }, chPaiementId: (ch.paiement_id as string | null) ?? null };
  }

  const du = round2money(Number(adherent.montant_total || 0));
  const encaisse = totalEncaisseEspeces(rows, { changementId: null });
  return { ok: true, cible: { du, encaisse, reste: resteDuEspeces(du, encaisse) }, chPaiementId: null };
}

/**
 * [020] Enregistre UN versement espèces (cotisation si changementId absent, sinon
 * supplément de changement de formule). Le serveur a le dernier mot : il revérifie
 * le reste dû et REFUSE tout dépassement. Idempotent : versementId (uuid) = clé
 * primaire de la ligne paiements → un double-clic ne crée jamais deux versements.
 * Les statuts dérivés sont ensuite recalculés par recalculerEtatPaiement (seul écrivain).
 */
export async function encaisserEspeces(
  supabase: SupabaseClient,
  p: { adherentId: string; versementId: string; montantEuros?: number; tout?: boolean; note?: string | null; changementId?: string | null },
): Promise<{ ok: true; dejaTraite?: boolean; cible: EncaissementCible } | { ok: false; status: number; error: string }> {
  const changementId = p.changementId ?? null;
  const c = await cibleEncaissementEspeces(supabase, p.adherentId, changementId);
  if (!c.ok) return c;
  // « Tout encaisser » : le serveur résout le montant = reste dû (un clic).
  const montant = p.tout ? c.cible.reste : round2money(Number(p.montantEuros || 0));
  if (!versementValide(montant, c.cible.reste)) {
    return { ok: false, status: 400, error: `Montant invalide : le reste dû est de ${c.cible.reste} €.` };
  }
  const note = (p.note ?? "").trim().slice(0, 80) || null;

  const ins = await supabase
    .from("paiements")
    .insert({
      id: p.versementId,
      adherent_id: p.adherentId,
      montant,
      statut: "paye",
      numero_echeance: null,
      stripe_payment_intent_id: null,
      changement_id: changementId,
      note,
      date_prevue: new Date().toISOString().slice(0, 10),
      date_paiement: new Date().toISOString(),
    })
    .select("id")
    .maybeSingle();
  // Idempotence : clé déjà présente (double-clic / rejeu) → on ne recrée rien.
  if (ins.error) {
    const dup = /duplicate key|23505/i.test(ins.error.message);
    if (!dup) return { ok: false, status: 500, error: ins.error.message };
    await recalculerEtatPaiement(p.adherentId, supabase);
    const after = await cibleEncaissementEspeces(supabase, p.adherentId, changementId);
    return { ok: true, dejaTraite: true, cible: after.ok ? after.cible : c.cible };
  }

  await recalculerEtatPaiement(p.adherentId, supabase);
  const after = await cibleEncaissementEspeces(supabase, p.adherentId, changementId);
  return { ok: true, cible: after.ok ? after.cible : c.cible };
}

/**
 * [020] Supprime UN versement espèces (correction d'erreur) et recalcule les
 * statuts. Refuse toute ligne qui n'est pas un versement espèces (carte / échéance
 * fractionnée / remboursée) : on ne touche jamais aux encaissements carte.
 */
export async function supprimerVersementEspeces(
  supabase: SupabaseClient,
  p: { adherentId: string; versementId: string },
): Promise<{ ok: true; cible: EncaissementCible } | { ok: false; status: number; error: string }> {
  const row = exigerData(
    await supabase
      .from("paiements")
      .select("id, adherent_id, statut, numero_echeance, stripe_payment_intent_id, changement_id")
      .eq("id", p.versementId)
      .maybeSingle(),
    "suppression versement: lecture",
  );
  if (!row || row.adherent_id !== p.adherentId) return { ok: false, status: 404, error: "Versement introuvable." };
  const estEspeces = row.numero_echeance == null && !row.stripe_payment_intent_id && row.statut === "paye";
  if (!estEspeces) return { ok: false, status: 409, error: "Seul un versement espèces peut être supprimé ici." };
  const changementId = (row.changement_id as string | null) ?? null;

  const del = await supabase.from("paiements").delete().eq("id", p.versementId);
  if (del.error) return { ok: false, status: 500, error: del.error.message };

  await recalculerEtatPaiement(p.adherentId, supabase);
  const after = await cibleEncaissementEspeces(supabase, p.adherentId, changementId);
  return { ok: true, cible: after.ok ? after.cible : { du: 0, encaisse: 0, reste: 0 } };
}

export type EcheanceCalendrier = { numero: number; montant: number; date: string };

/**
 * [021] DÉCALAGE des échéances NON ENCAISSÉES d'un dossier fractionné (report à la
 * demande de l'adhérent). CONCURRENCE AVEC LE CRON : chaque échéance n'est déplacée
 * que par une MISE À JOUR CONDITIONNELLE qui exige l'état exact attendu au moment de
 * l'écriture (même garde que le claim du cron) — si le cron l'a prise entre-temps
 * ('en_cours', ou un PaymentIntent rattaché), l'update matche 0 ligne et l'échéance
 * est REFUSÉE (jamais de croisement, jamais de double débit). L'idempotency key
 * Stripe `echeance-<id>-<date>` change avec la date → aucune collision.
 * Idempotence de l'action : `actionId` = PK du journal → un double-clic ne décale
 * pas deux fois. recalculerEtatPaiement reste le seul à écrire les statuts dérivés.
 */
export async function decalerEcheances(
  supabase: SupabaseClient,
  p: {
    adherentId: string;
    actionId: string;
    motif: string;
    mode: "tout" | "dates";
    mois?: number; // mode 'tout' (1..3)
    dates?: Record<string, string>; // mode 'dates' : paiementId -> ISO
    demainISO: string; // « demain » Paris (calculé par la route)
  },
  stripeArg?: ReturnType<typeof getStripe>, // injectable (tests)
): Promise<
  | { ok: true; dejaTraite?: boolean; deplacees: number; refusees: number; aVerifier: number; calendrier: EcheanceCalendrier[] }
  | { ok: false; status: number; error: string }
> {
  const adherent = exigerData(
    await supabase
      .from("adherents")
      .select("id, prenom, nom, email, date_naissance, annule_at")
      .eq("id", p.adherentId)
      .maybeSingle(),
    "décalage: lecture adhérent",
  );
  if (!adherent) return { ok: false, status: 404, error: "Dossier introuvable." };
  if (adherent.annule_at) return { ok: false, status: 409, error: "Dossier annulé ou arrêté : aucune échéance à décaler." };

  const echeances = exigerData(
    await supabase
      .from("paiements")
      .select("id, montant, statut, numero_echeance, date_prevue, stripe_payment_intent_id")
      .eq("adherent_id", p.adherentId)
      .not("numero_echeance", "is", null),
    "décalage: lecture échéances",
  );
  const eligibles = (echeances ?? [])
    .filter((e) => echeanceDecalable(e as Parameters<typeof echeanceDecalable>[0]))
    .sort((a, b) => (a.numero_echeance as number) - (b.numero_echeance as number));
  if (eligibles.length === 0) return { ok: false, status: 409, error: "Aucune échéance non encaissée à décaler." };

  // Date cible par échéance. Mode 'tout' : SERVEUR recalcule (+N mois, même jour /
  // dernier jour du mois) → pleinement autoritaire. Mode 'dates' : dates fournies.
  const mois = Math.min(3, Math.max(1, Math.round(Number(p.mois || 1))));
  const cible = new Map<string, string>();
  for (const e of eligibles) {
    const id = e.id as string;
    const iso = p.mode === "tout" ? decalerDateMois(e.date_prevue as string, mois) : (p.dates?.[id] ?? "");
    if (!iso) return { ok: false, status: 400, error: `Nouvelle date manquante pour le prélèvement ${e.numero_echeance}.` };
    cible.set(id, iso);
  }

  // Validation serveur (>= demain, ordre conservé).
  const v = validerNouvellesDates(
    eligibles.map((e) => ({ numero: e.numero_echeance as number, iso: cible.get(e.id as string)! })),
    p.demainISO,
  );
  if (!v.ok) return { ok: false, status: 400, error: v.error };

  // `avant` conserve aussi l'ANCIEN PaymentIntent (traçabilité d'un échec décalé).
  const avant = eligibles.map((e) => ({
    numero: e.numero_echeance as number,
    montant: Number(e.montant || 0),
    date: e.date_prevue as string,
    ...(e.statut === "echec" ? { pid: (e.stripe_payment_intent_id as string | null) ?? null } : {}),
  }));

  // CLAIM idempotent : actionId = PK du journal. Déjà présent → on NE rejoue PAS.
  const claim = await supabase
    .from("decalages_echeances")
    .insert({ id: p.actionId, adherent_id: p.adherentId, created_by: "admin", motif: p.motif.slice(0, 80), avant, apres: [] })
    .select("id")
    .maybeSingle();
  if (claim.error) {
    if (/duplicate key|23505/i.test(claim.error.message)) {
      const prev = exigerData(
        await supabase.from("decalages_echeances").select("apres").eq("id", p.actionId).maybeSingle(),
        "décalage: relecture action",
      );
      const cal = (prev?.apres as EcheanceCalendrier[] | undefined) ?? [];
      return { ok: true, dejaTraite: true, deplacees: cal.length, refusees: 0, aVerifier: 0, calendrier: cal };
    }
    return { ok: false, status: 500, error: claim.error.message };
  }

  // Application : MISE À JOUR CONDITIONNELLE par échéance (anti-croisement cron).
  let deplacees = 0;
  let refusees = 0;
  let aVerifier = 0;
  for (const e of eligibles) {
    const id = e.id as string;
    const nouvelle = cible.get(id)!;
    if (e.statut === "echec") {
      // Un échec N'EST PAS forcément terminal : un PaymentIntent resté en
      // requires_action (3D Secure off_session) peut encore aboutir plus tard.
      // AVANT de détacher le PI, on l'inspecte chez Stripe pour éviter un 2e débit.
      const pid = (e.stripe_payment_intent_id as string | null) ?? null;
      if (pid) {
        const stripe = stripeArg ?? getStripe();
        let pi: { status: string };
        try {
          pi = await stripe.paymentIntents.retrieve(pid);
        } catch {
          refusees++; // fail-closed : appel Stripe en échec → on ne décale pas.
          continue;
        }
        if (pi.status === "succeeded" || pi.status === "processing") {
          // L'argent est arrivé (ou en cours) sur ce PI → NE PAS décaler. Filet
          // « à vérifier » + alerte admin (arbitrage manuel, aucun décalage).
          await supabase.from("adherents").update({ paiement_a_verifier: true }).eq("id", p.adherentId);
          try {
            await sendAdminAlertePaiement({
              prenom: (adherent.prenom as string) ?? "",
              nom: (adherent.nom as string) ?? "",
              adherentId: p.adherentId,
              montant: Number(e.montant || 0),
              paymentIntentId: pid,
              issue: `Décalage REFUSÉ : le prélèvement ${e.numero_echeance} a un paiement « ${pi.status} » sur Stripe. Dossier passé « à vérifier », aucun décalage — arbitrage manuel requis.`,
            });
          } catch (err) {
            console.error("[DÉCALAGE] alerte à vérifier échouée:", p.adherentId, err);
          }
          aVerifier++;
          continue;
        }
        // Annulable (requires_payment_method / requires_action / requires_confirmation…)
        // → on ANNULE côté Stripe AVANT de détacher. Un PI canceled ne peut plus
        // aboutir (pas de 2e débit) et le webhook l'ignore.
        try {
          const canceled = await stripe.paymentIntents.cancel(pid);
          if (canceled.status !== "canceled") { refusees++; continue; } // fail-closed
        } catch {
          refusees++; // fail-closed
          continue;
        }
      }
      // PI absent ou désormais annulé → échec décalé : repasse « à venir », PI
      // effacé (clé d'idempotence neuve à la nouvelle date), relances d'impayé +
      // rappel J+48h arrêtés. Conditionnel sur statut='echec' (anti-croisement).
      const r = await supabase
        .from("paiements")
        .update({ date_prevue: nouvelle, statut: "en_attente", stripe_payment_intent_id: null, echec_a: null, rappel_echec_envoye: false, mail_echec_envoye: false, mail_echec_admin_envoye: false })
        .eq("id", id)
        .eq("statut", "echec")
        .select("id")
        .maybeSingle();
      if (r.data) deplacees++; else refusees++;
    } else {
      // À venir jamais tentée : on ne change QUE la date, et seulement si toujours
      // 'en_attente' sans PaymentIntent (sinon le cron l'a prise → refus).
      const r = await supabase
        .from("paiements")
        .update({ date_prevue: nouvelle })
        .eq("id", id)
        .eq("statut", "en_attente")
        .is("stripe_payment_intent_id", null)
        .select("id")
        .maybeSingle();
      if (r.data) deplacees++; else refusees++;
    }
  }

  // Statut dérivé par la source unique (prochaine échéance, sortie d'échec si plus
  // aucune ligne en echec, etc.).
  await recalculerEtatPaiement(p.adherentId, supabase);

  // Calendrier RÉEL après coup (échéances restantes non encaissées) → journal + mail.
  const apresRows = exigerData(
    await supabase
      .from("paiements")
      .select("montant, statut, numero_echeance, date_prevue")
      .eq("adherent_id", p.adherentId)
      .not("numero_echeance", "is", null)
      .in("statut", ["en_attente", "en_cours", "echec"]),
    "décalage: calendrier après",
  );
  const calendrier: EcheanceCalendrier[] = (apresRows ?? [])
    .map((e) => ({ numero: e.numero_echeance as number, montant: Number(e.montant || 0), date: e.date_prevue as string }))
    .sort((a, b) => a.numero - b.numero);
  await supabase.from("decalages_echeances").update({ apres: calendrier }).eq("id", p.actionId);

  // Un SEUL mail à l'adhérent (parent si mineur), chaleureux, sans le motif interne.
  try {
    if (adherent.email && calendrier.length > 0) {
      await sendDecalageEcheances({
        email: adherent.email as string,
        prenom: (adherent.prenom as string) ?? "",
        mineur: estMineur(adherent.date_naissance as string),
        echeances: calendrier,
      });
    }
  } catch (e) {
    console.error("[DÉCALAGE] mail adhérent échoué:", p.adherentId, e);
  }

  return { ok: true, deplacees, refusees, aVerifier, calendrier };
}

// ============================================================================
// [025] MODIFIER L'ÉCHÉANCIER : encaissement espèces sur un dossier carte + recalcul
// atomique de l'échéancier restant (modes répartir / réduire / personnaliser).
// ============================================================================
const eurosToCents = (e: number) => Math.round(Number(e || 0) * 100);
const centsToEuros = (c: number) => Math.round(c) / 100;

type EcheanceRestante = {
  id: string; numero: number; montantCents: number; date: string; statut: string; pid: string | null; modifiable: boolean;
};

/** État de l'échéancier CARTE d'un dossier (reste dû, échéances restantes, en vol). */
export async function etatEcheancierCarte(
  supabase: SupabaseClient,
  adherentId: string,
): Promise<
  | { ok: true; adherent: { id: string; prenom: string; nom: string; email: string | null; date_naissance: string | null; montant_total: number; nb_echeances: number; mode_paiement: string; annule_at: string | null }; restantes: EcheanceRestante[]; resteDuCents: number; enVol: number; cardPaidCents: number; cashCents: number; maxNumeroCarte: number }
  | { ok: false; status: number; error: string }
> {
  const a = exigerData(
    await supabase.from("adherents").select("id, prenom, nom, email, date_naissance, montant_total, nb_echeances, mode_paiement, annule_at").eq("id", adherentId).maybeSingle(),
    "échéancier: lecture adhérent",
  );
  if (!a) return { ok: false, status: 404, error: "Dossier introuvable." };

  const rows = await lignesEspeces(supabase, adherentId); // id, montant, statut, numero, pid, changement_id
  const all = exigerData(
    await supabase.from("paiements").select("id, montant, statut, numero_echeance, date_prevue, stripe_payment_intent_id").eq("adherent_id", adherentId).not("numero_echeance", "is", null),
    "échéancier: lecture échéances",
  );
  const cardPaidCents = (all ?? []).filter((r) => r.statut === "paye").reduce((s, r) => s + eurosToCents(Number(r.montant || 0)), 0);
  const cashCents = eurosToCents(totalEncaisseEspeces(rows, { changementId: null }));

  const restantesRows = (all ?? [])
    .filter((r) => ["en_attente", "echec", "en_cours"].includes(r.statut as string))
    .sort((x, y) => (x.numero_echeance as number) - (y.numero_echeance as number));
  const restantes: EcheanceRestante[] = restantesRows.map((r) => ({
    id: r.id as string,
    numero: r.numero_echeance as number,
    montantCents: eurosToCents(Number(r.montant || 0)),
    date: r.date_prevue as string,
    statut: r.statut as string,
    pid: (r.stripe_payment_intent_id as string | null) ?? null,
    modifiable: echeanceDecalable(r as Parameters<typeof echeanceDecalable>[0]),
  }));
  const enVol = restantes.filter((e) => !e.modifiable).length;
  // Reste dû RÉEL = total du dossier − (carte encaissée + espèces de la cotisation).
  // En état cohérent il égale la somme des échéances restantes ; après la suppression
  // d'un versement espèces, l'écart « redevient dû » et l'échéancier se recompose au
  // prochain passage (mode « répartir » reconstruit sur ce reste).
  const totalCents = eurosToCents(Number((a as { montant_total?: number }).montant_total || 0));
  const resteDuCents = Math.max(0, totalCents - cardPaidCents - cashCents);
  // Max numéro sur TOUTES les échéances (payées incluses) → numérotation sûre des
  // ajouts en mode « Personnaliser » (jamais de doublon de numéro, même sans unique).
  const maxNumeroCarte = Math.max(0, ...(all ?? []).map((r) => Number(r.numero_echeance || 0)));
  return { ok: true, adherent: a as never, restantes, resteDuCents, enVol, cardPaidCents, cashCents, maxNumeroCarte };
}

// Inspecte et neutralise les PaymentIntents des échéances en ÉCHEC avant réécriture
// (EXACTEMENT la sécurité du décalage) : succeeded/processing → « à vérifier » +
// alerte (on ABANDONNE l'opération) ; sinon annulation Stripe ; fail-closed.
async function neutraliserEchecs(
  supabase: SupabaseClient,
  stripe: ReturnType<typeof getStripe>,
  adherent: { id: string; prenom: string; nom: string },
  echecs: { pid: string; numero: number; montantCents: number }[],
): Promise<{ ok: true } | { ok: false; status: number; error: string; aVerifier?: boolean }> {
  for (const e of echecs) {
    let pi: { status: string };
    try {
      pi = await stripe.paymentIntents.retrieve(e.pid);
    } catch {
      return { ok: false, status: 502, error: "Vérification du paiement impossible (Stripe). Réessayez." };
    }
    if (pi.status === "succeeded" || pi.status === "processing") {
      await supabase.from("adherents").update({ paiement_a_verifier: true }).eq("id", adherent.id);
      try {
        await sendAdminAlertePaiement({
          prenom: adherent.prenom, nom: adherent.nom, adherentId: adherent.id,
          montant: centsToEuros(e.montantCents), paymentIntentId: e.pid,
          issue: `Modification d'échéancier REFUSÉE : le prélèvement ${e.numero} a un paiement « ${pi.status} » sur Stripe. Dossier passé « à vérifier », aucune modification — arbitrage manuel requis.`,
        });
      } catch (err) { console.error("[ÉCHÉANCIER] alerte à vérifier échouée:", adherent.id, err); }
      return { ok: false, status: 409, error: `Le prélèvement ${e.numero} a déjà abouti (ou est en cours) chez Stripe. Dossier passé « à vérifier » : arbitrage manuel requis.`, aVerifier: true };
    }
    try {
      const canceled = await stripe.paymentIntents.cancel(e.pid);
      if (canceled.status !== "canceled") return { ok: false, status: 502, error: "Annulation du paiement en échec impossible. Réessayez." };
    } catch {
      return { ok: false, status: 502, error: "Annulation du paiement en échec impossible (Stripe). Réessayez." };
    }
  }
  return { ok: true };
}

export type ModifEcheancierParams = {
  adherentId: string;
  actionId: string;
  montantEspecesEuros: number; // 0 = modification sans encaissement
  note?: string | null;
  motif?: string | null;
  mode: "repartir" | "reduire" | "personnalise";
  kGardees?: number; // mode 'reduire'
  personnalise?: { montantCents: number; date: string }[]; // mode 'personnalise'
  demainISO: string;
};

/**
 * [025] Encaisse des espèces sur un dossier carte (ou modifie seulement) et
 * recalcule l'échéancier restant. Le SERVEUR a le dernier mot : il relit l'état,
 * refuse tout dépassement et toute échéance sous le minimum, neutralise les
 * PaymentIntents en échec (sécurité du décalage), puis applique TOUT atomiquement
 * via la fonction SQL modifier_echeancier (versement + échéancier = tout ou rien).
 * Idempotent par actionId (= PK du journal). recalculerEtatPaiement reste le seul
 * écrivain des statuts dérivés.
 */
export async function modifierEcheancier(
  supabase: SupabaseClient,
  p: ModifEcheancierParams,
  stripeArg?: ReturnType<typeof getStripe>,
): Promise<
  | { ok: true; dejaTraite?: boolean; solde: boolean; calendrier: EcheanceCalendrier[]; resteCents: number; especesCents: number }
  | { ok: false; status: number; error: string; aVerifier?: boolean; proposeReduire?: boolean; maxEcheances?: number }
> {
  const etat = await etatEcheancierCarte(supabase, p.adherentId);
  if (!etat.ok) return etat;
  const { adherent, restantes, resteDuCents, enVol, maxNumeroCarte } = etat;

  // Éligibilité : dossier carte (échéances numérotées), non annulé, au moins une
  // échéance modifiable, et AUCUN prélèvement en cours.
  const estCarte = /^stripe_\d+x$/.test(adherent.mode_paiement) || (adherent.nb_echeances || 1) > 1;
  if (!estCarte) return { ok: false, status: 409, error: "Cette action ne concerne que les dossiers en carte en plusieurs fois." };
  if (adherent.annule_at) return { ok: false, status: 409, error: "Dossier annulé ou arrêté." };
  const modifiables = restantes.filter((e) => e.modifiable);
  if (modifiables.length === 0) return { ok: false, status: 409, error: "Aucune échéance non encaissée à modifier." };
  if (enVol > 0) return { ok: false, status: 409, error: "Un prélèvement est en cours : réessayez dans quelques minutes." };

  // Montant espèces : serveur revérifie le plafond (reste dû = somme des modifiables).
  const especesCents = Math.max(0, eurosToCents(p.montantEspecesEuros));
  if (especesCents > resteDuCents) return { ok: false, status: 400, error: `Le montant dépasse le reste dû (${centsToEuros(resteDuCents).toFixed(2).replace(".", ",")} €).` };
  const newTotalCents = resteDuCents - especesCents;
  if (newTotalCents > 0 && newTotalCents < MIN_ECHEANCE_CENTS) {
    return { ok: false, status: 400, error: `Le reste (${centsToEuros(newTotalCents).toFixed(2).replace(".", ",")} €) est inférieur au minimum : encaissez tout le reste, ou laissez au moins ${centsToEuros(MIN_ECHEANCE_CENTS).toFixed(2).replace(".", ",")} €.` };
  }

  const base = modifiables.map((e) => ({ id: e.id, numero: e.numero, date: e.date }));
  let updates: LigneEcheancier[] = [];
  let inserts: { numero: number; montantCents: number; date: string }[] = [];
  let annuleIds: string[] = [];

  if (p.mode === "repartir") {
    const r = modeRepartir(base, newTotalCents, MIN_ECHEANCE_CENTS);
    if (r.sousMinimum) {
      return { ok: false, status: 400, error: "Certaines échéances passeraient sous le minimum. Réduisez le nombre d'échéances.", proposeReduire: true, maxEcheances: maxEcheances(newTotalCents, MIN_ECHEANCE_CENTS) };
    }
    updates = r.lignes;
  } else if (p.mode === "reduire") {
    const k = Math.max(1, Math.min(Math.round(Number(p.kGardees || 1)), modifiables.length));
    if (newTotalCents > 0 && k > maxEcheances(newTotalCents, MIN_ECHEANCE_CENTS)) {
      return { ok: false, status: 400, error: `Avec ce reste, au plus ${maxEcheances(newTotalCents, MIN_ECHEANCE_CENTS)} échéance(s) possible(s) (minimum ${centsToEuros(MIN_ECHEANCE_CENTS).toFixed(2).replace(".", ",")} € chacune).` };
    }
    updates = modeReduire(base, k, newTotalCents).lignes;
  } else {
    // Personnaliser : la somme doit être EXACTEMENT le reste après espèces.
    const saisie = (p.personnalise ?? []).map((l, i) => ({ id: null as string | null, numero: i + 1, montantCents: Math.round(l.montantCents), date: l.date }));
    const v = validerPersonnalise(saisie, newTotalCents, MIN_ECHEANCE_CENTS, p.demainISO);
    if (!v.ok) return { ok: false, status: 400, error: v.error };
    const maxNumero = maxNumeroCarte; // sur TOUTES les échéances (payées incluses)
    saisie.forEach((l, i) => {
      if (i < modifiables.length) updates.push({ id: modifiables[i].id, numero: modifiables[i].numero, montantCents: l.montantCents, date: l.date });
      else inserts.push({ numero: maxNumero + (i - modifiables.length) + 1, montantCents: l.montantCents, date: l.date });
    });
  }

  // UNIFORME : toute échéance modifiable NON réécrite est retirée (annulée) — dont
  // TOUTES quand les espèces soldent le reste (newTotal = 0). Jamais de prélèvement
  // résiduel à l'ancien montant.
  annuleIds = modifiables.filter((e) => !updates.some((u) => u.id === e.id)).map((e) => e.id);

  // Dates : au plus tôt demain, ordre conservé (modes répartir/réduire gardent les
  // dates d'origine, déjà >= aujourd'hui ; on revalide quand même par sécurité).
  const toutesLignes = [...updates, ...inserts.map((i) => ({ id: null, numero: i.numero, montantCents: i.montantCents, date: i.date }))]
    .sort((x, y) => x.date.localeCompare(y.date));

  // Sécurité PaymentIntents : TOUTE échéance en échec touchée (réécrite OU annulée)
  // voit son PI inspecté puis annulé avant l'écriture (sécurité du décalage) ; sinon
  // un PI resté en requires_action pourrait aboutir après coup (double débit).
  const echecs = modifiables.filter((e) => e.statut === "echec" && e.pid).map((e) => ({ pid: e.pid!, numero: e.numero, montantCents: e.montantCents }));
  if (echecs.length > 0) {
    const n = await neutraliserEchecs(supabase, stripeArg ?? getStripe(), adherent, echecs);
    if (!n.ok) return n;
  }

  // Journal : avant/après.
  const avant = modifiables.map((e) => ({ numero: e.numero, montant: centsToEuros(e.montantCents), date: e.date }));
  const apres: EcheanceCalendrier[] = toutesLignes.map((l) => ({ numero: l.numero, montant: centsToEuros(l.montantCents), date: l.date }));
  const versementId = especesCents > 0 ? crypto.randomUUID() : null;

  const { data, error } = await supabase.rpc("modifier_echeancier", {
    p_adherent: p.adherentId,
    p_action: p.actionId,
    p_versement: versementId ? { id: versementId, montant: centsToEuros(especesCents), note: (p.note ?? "").trim().slice(0, 80) || null } : null,
    p_updates: updates.map((u) => ({ id: u.id, montant: centsToEuros(u.montantCents), date: u.date })),
    p_inserts: inserts.map((i) => ({ numero: i.numero, montant: centsToEuros(i.montantCents), date: i.date })),
    p_annule: annuleIds,
    p_journal: { type_operation: "echeancier", avant, apres, montant_especes_cents: especesCents, motif: (p.motif ?? "").trim().slice(0, 80) || null, created_by: "admin" },
  });
  if (error) {
    if (/echeance_indisponible/i.test(error.message)) {
      return { ok: false, status: 409, error: "Un prélèvement est en cours : réessayez dans quelques minutes." };
    }
    return { ok: false, status: 500, error: error.message };
  }
  const deja = !!(data as { deja?: boolean } | null)?.deja;

  // Statut dérivé par la source unique (mixte carte + espèces géré par le recalcul).
  await recalculerEtatPaiement(p.adherentId, supabase);

  // Calendrier réel après coup → mail.
  const apresRows = exigerData(
    await supabase.from("paiements").select("montant, numero_echeance, date_prevue").eq("adherent_id", p.adherentId).not("numero_echeance", "is", null).in("statut", ["en_attente", "en_cours", "echec"]),
    "échéancier: calendrier après",
  );
  const calendrier: EcheanceCalendrier[] = (apresRows ?? [])
    .map((e) => ({ numero: e.numero_echeance as number, montant: Number(e.montant || 0), date: e.date_prevue as string }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const solde = calendrier.length === 0;

  if (!deja) {
    try {
      if (adherent.email) {
        await sendEncaissementEcheancier({
          email: adherent.email, prenom: adherent.prenom, mineur: estMineur(adherent.date_naissance),
          especesEuros: centsToEuros(especesCents), dateFr: new Intl.DateTimeFormat("fr-FR").format(new Date()),
          echeances: calendrier, resteEuros: centsToEuros(newTotalCents), solde,
        });
      }
    } catch (e) { console.error("[ÉCHÉANCIER] mail adhérent échoué:", p.adherentId, e); }
  }

  return { ok: true, dejaTraite: deja, solde, calendrier, resteCents: newTotalCents, especesCents };
}

// ============================================================================
// [026] ENCAISSER DES ESPÈCES sur un dossier « PAIEMENT À FINALISER » (carte
// choisie — ou aucun mode — rien encaissé). Invalide d'abord le paiement carte en
// suspens (anti double-paiement), puis enregistre le versement atomiquement.
// ============================================================================

type SupplementDu = { changementId: string; resteCents: number };

/**
 * Reste dû d'un dossier à finaliser. Le reste dû TOTAL inclut la COTISATION (total
 * − espèces de cotisation déjà encaissées) ET les SUPPLÉMENTS de changement de
 * formule encore dus (ils restent dus : l'encaissement ne les fait pas disparaître).
 * Expose aussi s'il existe une ligne en_cours (prélèvement en route → refus).
 */
export async function etatAFinaliser(
  supabase: SupabaseClient,
  adherentId: string,
): Promise<
  | { ok: true; adherent: { id: string; prenom: string; nom: string; email: string | null; date_naissance: string | null; montant_total: number; mode_paiement: string | null; statut_paiement: string; annule_at: string | null; stripe_payment_intent_id: string | null; stripe_setup_intent_id: string | null }; cotisationResteCents: number; supplementsDus: SupplementDu[]; supplementsResteCents: number; resteDuCents: number; cashCents: number; enCours: boolean }
  | { ok: false; status: number; error: string }
> {
  const a = exigerData(
    await supabase.from("adherents").select("id, prenom, nom, email, date_naissance, montant_total, mode_paiement, statut_paiement, annule_at, stripe_payment_intent_id, stripe_setup_intent_id").eq("id", adherentId).maybeSingle(),
    "à finaliser: lecture adhérent",
  );
  if (!a) return { ok: false, status: 404, error: "Dossier introuvable." };

  const rows = await lignesEspeces(supabase, adherentId); // id, montant, statut, numero, pid, changement_id
  const cashCents = eurosToCents(totalEncaisseEspeces(rows, { changementId: null }));
  const cotisationResteCents = Math.max(0, eurosToCents(Number((a as { montant_total?: number }).montant_total || 0)) - cashCents);

  // Prélèvement en cours (claim du cron) sur une échéance ?
  const enCours = (rows as { statut: string; numero_echeance: number | null }[]).some((r) => r.statut === "en_cours");

  // Suppléments de changement de formule ENCORE DUS (cas b séparé, hors offerts).
  // Encaissé d'un supplément = versements liés (changement_id) + éventuelle ligne
  // historique (paiement_id). Jamais annulé par cet encaissement.
  const supplementsDus: SupplementDu[] = [];
  const chg = await supabase
    .from("changements_formule")
    .select("id, montant_cents, mode_reglement, statut, paiement_id")
    .eq("dossier_id", adherentId)
    .eq("statut", "actif");
  if (!chg.error) {
    for (const c of chg.data ?? []) {
      const m = c.mode_reglement as string | null;
      const duCents = Math.round(Number(c.montant_cents || 0));
      if (duCents <= 0 || !(m === "a_regler" || m === "especes" || m === "carte")) continue;
      let enc = 0;
      for (const r of rows as { id: string; statut: string | null; montant: number | string | null; changement_id?: string | null }[]) {
        if (r.statut !== "paye") continue;
        if (r.changement_id === c.id || ((r.changement_id ?? null) == null && r.id === (c.paiement_id as string | null))) enc += eurosToCents(Number(r.montant || 0));
      }
      const resteCents = Math.max(0, duCents - enc);
      if (resteCents > 0) supplementsDus.push({ changementId: c.id as string, resteCents });
    }
  }
  const supplementsResteCents = supplementsDus.reduce((s, x) => s + x.resteCents, 0);
  const resteDuCents = cotisationResteCents + supplementsResteCents;
  return { ok: true, adherent: a as never, cotisationResteCents, supplementsDus, supplementsResteCents, resteDuCents, cashCents, enCours };
}

// Invalide tout paiement carte en suspens AVANT d'encaisser (sécurité du décalage).
// PaymentIntent 1x : succeeded/processing → refus + « à vérifier » ; sinon annulation
// vérifiée. SetupIntent fractionné : annulé si possible (ne débite jamais). Fail-closed.
async function invaliderCarteEnSuspens(
  supabase: SupabaseClient,
  stripe: ReturnType<typeof getStripe>,
  a: { id: string; prenom: string; nom: string; montant_total: number; stripe_payment_intent_id: string | null; stripe_setup_intent_id: string | null },
): Promise<{ ok: true } | { ok: false; status: number; error: string; aVerifier?: boolean }> {
  if (a.stripe_payment_intent_id) {
    let pi: { status: string };
    try { pi = await stripe.paymentIntents.retrieve(a.stripe_payment_intent_id); }
    catch { return { ok: false, status: 502, error: "Vérification du paiement impossible (Stripe). Réessayez." }; }
    if (pi.status === "succeeded" || pi.status === "processing") {
      await supabase.from("adherents").update({ paiement_a_verifier: true }).eq("id", a.id);
      try {
        await sendAdminAlertePaiement({ prenom: a.prenom, nom: a.nom, adherentId: a.id, montant: Number(a.montant_total || 0), paymentIntentId: a.stripe_payment_intent_id, issue: `Encaissement espèces REFUSÉ : un paiement carte est « ${pi.status} » sur Stripe. Dossier passé « à vérifier », rien encaissé — arbitrage manuel requis.` });
      } catch (e) { console.error("[À FINALISER] alerte à vérifier échouée:", a.id, e); }
      return { ok: false, status: 409, error: "Un paiement carte a déjà abouti (ou est en cours) chez Stripe. Dossier passé « à vérifier » : arbitrage manuel requis.", aVerifier: true };
    }
    if (pi.status !== "canceled") {
      try { const c = await stripe.paymentIntents.cancel(a.stripe_payment_intent_id); if (c.status !== "canceled") return { ok: false, status: 502, error: "Annulation du paiement carte impossible. Réessayez." }; }
      catch { return { ok: false, status: 502, error: "Annulation du paiement carte impossible (Stripe). Réessayez." }; }
    }
  }
  if (a.stripe_setup_intent_id) {
    let si: { status: string };
    try { si = await stripe.setupIntents.retrieve(a.stripe_setup_intent_id); }
    catch { return { ok: false, status: 502, error: "Vérification de l'enregistrement de carte impossible (Stripe). Réessayez." }; }
    if (si.status !== "succeeded" && si.status !== "canceled") {
      try { await stripe.setupIntents.cancel(a.stripe_setup_intent_id); }
      catch { return { ok: false, status: 502, error: "Annulation de l'enregistrement de carte impossible (Stripe). Réessayez." }; }
    }
    // succeeded : carte enregistrée mais AUCUN débit ; l'id est effacé en base
    // (confirm-payment ne pourra plus charger) → pas de double-paiement.
  }
  return { ok: true };
}

/**
 * Encaisse des espèces sur un dossier à finaliser. Le serveur plafonne au reste dû,
 * invalide le paiement carte en suspens (fail-closed), puis applique TOUT
 * atomiquement (fonction SQL encaisser_a_finaliser). Idempotent par versementId.
 * `resteEnCarte` : si le versement est PARTIEL, true = l'adhérent réglera le reste
 * par carte (dossier reste en carte) ; false = reste en espèces (passe en especes).
 */
export async function encaisserSurDossierAFinaliser(
  supabase: SupabaseClient,
  p: { adherentId: string; versementId: string; montantEuros?: number; tout?: boolean; note?: string | null; resteEnCarte?: boolean },
  stripeArg?: ReturnType<typeof getStripe>,
): Promise<
  | { ok: true; dejaTraite?: boolean; solde: boolean; resteCents: number; especesCents: number; resteMode: "especes" | "carte" }
  | { ok: false; status: number; error: string; aVerifier?: boolean }
> {
  const etat = await etatAFinaliser(supabase, p.adherentId);
  if (!etat.ok) return etat;
  const { adherent, resteDuCents, cotisationResteCents, supplementsDus } = etat;
  if (adherent.annule_at) return { ok: false, status: 409, error: "Dossier annulé ou arrêté." };
  // Prélèvement en cours → refus COMPLET, rien écrit (ni Stripe, ni base).
  if (etat.enCours) return { ok: false, status: 409, error: "Un prélèvement est en cours : réessayez dans quelques minutes." };
  if (resteDuCents <= 0) return { ok: false, status: 409, error: "Ce dossier est déjà soldé." };

  const cashCents = p.tout ? resteDuCents : eurosToCents(Number(p.montantEuros || 0));
  if (cashCents <= 0 || cashCents > resteDuCents) {
    return { ok: false, status: 400, error: `Montant invalide : le reste dû est de ${centsToEuros(resteDuCents).toFixed(2).replace(".", ",")} €.` };
  }
  const solde = cashCents >= resteDuCents;

  // Allocation : COTISATION d'abord, puis les SUPPLÉMENTS encore dus (dans l'ordre).
  const cotisationPart = Math.min(cashCents, cotisationResteCents);
  let reste = cashCents - cotisationPart;
  const versements: { id: string; montant: number; note: string | null; changement_id: string | null }[] = [];
  const note = (p.note ?? "").trim().slice(0, 80) || null;
  if (cotisationPart > 0) versements.push({ id: p.versementId, montant: centsToEuros(cotisationPart), note, changement_id: null });
  for (const sup of supplementsDus) {
    if (reste <= 0) break;
    const part = Math.min(reste, sup.resteCents);
    reste -= part;
    versements.push({ id: versements.length === 0 ? p.versementId : crypto.randomUUID(), montant: centsToEuros(part), note: null, changement_id: sup.changementId });
  }
  // La COTISATION (hors supplément) passe-t-elle en espèces, ou reste-t-elle à régler
  // par carte ? (le supplément est indépendant). passerEspeces pilote le mode.
  const cotisationSoldee = cotisationPart >= cotisationResteCents;
  const passerEspeces = cotisationSoldee || !p.resteEnCarte;

  // Sécurité Stripe (uniquement s'il reste une intention en suspens).
  if (adherent.stripe_payment_intent_id || adherent.stripe_setup_intent_id) {
    const inv = await invaliderCarteEnSuspens(supabase, stripeArg ?? getStripe(), adherent);
    if (!inv.ok) return inv;
  }

  const { data, error } = await supabase.rpc("encaisser_a_finaliser", {
    p_adherent: p.adherentId,
    p_versements: versements,
    p_passer_especes: passerEspeces,
  });
  if (error) {
    if (/prelevement_en_cours/i.test(error.message)) return { ok: false, status: 409, error: "Un prélèvement est en cours : réessayez dans quelques minutes." };
    return { ok: false, status: 500, error: error.message };
  }
  const deja = !!(data as { deja?: boolean } | null)?.deja;

  await recalculerEtatPaiement(p.adherentId, supabase);

  const resteApresCents = resteDuCents - cashCents;
  // Reste réglé par carte seulement si une PART de COTISATION reste à payer par carte.
  const resteMode: "especes" | "carte" = solde ? "especes" : p.resteEnCarte && cotisationResteCents - cotisationPart > 0 ? "carte" : "especes";
  if (!deja && adherent.email) {
    try {
      await sendEncaissementAFinaliser({
        email: adherent.email, prenom: adherent.prenom, mineur: estMineur(adherent.date_naissance),
        especesEuros: centsToEuros(cashCents), dateFr: new Intl.DateTimeFormat("fr-FR").format(new Date()),
        solde, resteEuros: centsToEuros(resteApresCents), resteMode, lienEspace: `${SITE_URL}/mon-espace`,
      });
    } catch (e) { console.error("[À FINALISER] mail adhérent échoué:", p.adherentId, e); }
  }
  return { ok: true, dejaTraite: deja, solde, resteCents: resteApresCents, especesCents: cashCents, resteMode };
}

/** Marque l'échéance liée à un PaymentIntent comme payée. */
export async function marquerEcheancePayee(
  paymentIntentId: string,
  supabaseArg?: SupabaseClient,
): Promise<boolean> {
  const supabase = supabaseArg ?? getSupabaseAdmin();
  const paiement = exigerData(
    await supabase
      .from("paiements")
      .select("id, adherent_id, statut")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .maybeSingle(),
    "marquerEcheancePayee: lecture paiement",
  );
  if (!paiement) return false;

  if (paiement.statut !== "paye") {
    await supabase
      .from("paiements")
      .update({ statut: "paye", date_paiement: new Date().toISOString() })
      .eq("id", paiement.id);
  }
  // Statut dossier DÉRIVÉ par la source unique (sort d'échec si plus aucune ligne echec).
  await recalculerEtatPaiement(paiement.adherent_id, supabase);
  return true;
}

/**
 * Sortie de l'état d'échec quand plus aucune échéance n'est en échec. Désormais une
 * SIMPLE DÉLÉGATION à recalculerEtatPaiement : le statut (dont 'echec_paiement') est
 * DÉRIVÉ des lignes réelles par la source unique — plus de second écrivain.
 */
export async function nettoyerStatutEchec(adherentId: string, supabaseArg?: SupabaseClient): Promise<void> {
  await recalculerEtatPaiement(adherentId, supabaseArg);
}

/**
 * Post-succès d'une RÉGULARISATION self-service :
 * 1) remplace la carte par défaut du client (échéances futures sur la nouvelle carte),
 * 2) marque l'échéance liée payée (+ recalcul),
 * 3) sort le dossier de 'echec_paiement' s'il ne reste plus d'échec.
 * Idempotent (appelé par /confirm ET par le webhook).
 */
export async function appliquerRegularisation(
  pi: Stripe.PaymentIntent,
  supabaseArg?: SupabaseClient,
): Promise<void> {
  const adherentId = pi.metadata?.adherentId;
  if (!adherentId) return;
  const supabase = supabaseArg ?? getSupabaseAdmin();

  const pm = typeof pi.payment_method === "string" ? pi.payment_method : null;
  const customer = typeof pi.customer === "string" ? pi.customer : null;
  if (customer && pm) {
    try {
      await getStripe().customers.update(customer, {
        invoice_settings: { default_payment_method: pm },
      });
      await supabase
        .from("adherents")
        .update({ stripe_customer_id: customer })
        .eq("id", adherentId);
    } catch (e) {
      console.error("Régul: maj carte par défaut:", e);
    }
  }

  await marquerEcheancePayee(pi.id, supabase); // → recalculerEtatPaiement dérive le statut (sort d'échec)
}

// Extrait un id depuis un champ Stripe qui peut être une string ou un objet.
function stripeId(v: string | { id?: string } | null | undefined): string | null {
  if (!v) return null;
  return typeof v === "string" ? v : v.id ?? null;
}

/**
 * Reflet d'un remboursement Stripe (fait dans le dashboard ou via l'API).
 * Idempotent : on FIXE le montant remboursé de l'échéance (= amount_refunded du
 * charge) puis on recalcule le cumul du dossier. Aucun mouvement d'argent ici.
 */
export async function appliquerRemboursement(
  charge: Stripe.Charge,
): Promise<void> {
  const pi = stripeId(charge.payment_intent);
  if (!pi) return;
  const supabase = getSupabaseAdmin();

  const paiement = exigerData(
    await supabase
      .from("paiements")
      .select("id, adherent_id, statut")
      .eq("stripe_payment_intent_id", pi)
      .maybeSingle(),
    "appliquerRemboursement: lecture paiement",
  );
  if (!paiement) return; // charge non rattachée à une échéance connue

  const refundedThis = Math.round(Number(charge.amount_refunded ?? 0)) / 100;
  const fully = charge.refunded === true;
  await supabase
    .from("paiements")
    .update({
      montant_rembourse: refundedThis,
      // Remboursée à 100 % → 'rembourse'. Partiel → on garde le statut existant.
      ...(fully ? { statut: "rembourse" } : {}),
    })
    .eq("id", paiement.id);

  // Cumul dossier (recalcul = idempotent même si l'event est rejoué). CRITIQUE :
  // `lignes ?? []` sur une requête EN ÉCHEC donnerait un cumul de 0 → montant
  // remboursé du dossier écrasé à tort. exigerData lève d'abord.
  const lignes = exigerData(
    await supabase
      .from("paiements")
      .select("montant_rembourse")
      .eq("adherent_id", paiement.adherent_id),
    "appliquerRemboursement: cumul remboursements",
  );
  const total =
    Math.round(
      (lignes ?? []).reduce((s, r) => s + Number(r.montant_rembourse || 0), 0) *
        100,
    ) / 100;

  await supabase
    .from("adherents")
    .update({
      montant_rembourse: total,
      rembourse_at: total > 0 ? new Date().toISOString() : null,
    })
    .eq("id", paiement.adherent_id);
}

/**
 * Reflet d'un litige (chargeback) Stripe.
 * - 'ouvert' (dispute.created) : flag + on STOPPE les échéances futures (on ne
 *   prélève plus une carte contestée).
 * - 'gagne' / 'perdu' (dispute.closed) : on met à jour l'issue.
 * Idempotent.
 */
export async function appliquerLitige(
  dispute: Stripe.Dispute,
  statut: "ouvert" | "gagne" | "perdu",
): Promise<void> {
  const pi = stripeId(dispute.payment_intent) ?? stripeId(dispute.charge);
  if (!pi) return;
  const supabase = getSupabaseAdmin();

  const paiement = exigerData(
    await supabase
      .from("paiements")
      .select("adherent_id")
      .eq("stripe_payment_intent_id", pi)
      .maybeSingle(),
    "appliquerLitige: lecture paiement",
  );
  if (!paiement) return;
  const adherentId = paiement.adherent_id;

  await supabase
    .from("adherents")
    .update({ litige: true, litige_statut: statut })
    .eq("id", adherentId);

  // Litige ouvert → on coupe les prélèvements à venir (sécurité).
  if (statut === "ouvert") {
    await supabase
      .from("paiements")
      .update({ statut: "annule" })
      .eq("adherent_id", adherentId)
      .in("statut", ["en_attente", "en_cours"])
      .not("numero_echeance", "is", null);
    await supabase
      .from("adherents")
      .update({ prochaine_echeance: null })
      .eq("id", adherentId);
  }
}

/**
 * Annule une inscription côté ÉCHÉANCES : passe toutes les échéances non réglées
 * (en_attente / en_cours / echec) en 'annule' → le cron ne les prélève plus, et
 * pose annule_at (une seule fois) + vide prochaine_echeance. Aucun mouvement
 * d'argent. Partagé par /annuler et /gerer-paiement.
 */
export async function annulerEcheances(
  supabase: SupabaseClient,
  adherentId: string,
): Promise<{ annulees: number }> {
  const data = exigerData(
    await supabase
      .from("paiements")
      .update({ statut: "annule" })
      .eq("adherent_id", adherentId)
      .in("statut", ["en_attente", "en_cours", "echec"])
      .not("numero_echeance", "is", null)
      .select("id"),
    "annulerEcheances: update échéances",
  );
  await supabase
    .from("adherents")
    .update({ prochaine_echeance: null })
    .eq("id", adherentId);
  // annule_at posé une seule fois (ne pas écraser une annulation antérieure).
  await supabase
    .from("adherents")
    .update({ annule_at: new Date().toISOString() })
    .eq("id", adherentId)
    .is("annule_at", null);
  return { annulees: data?.length ?? 0 };
}

/**
 * Alloue un montant à rembourser (en CENTIMES) sur les échéances payées, de la
 * plus récente à la plus ancienne : dernière remboursée en entier, puis
 * partiellement la précédente, etc. Arithmétique entière (centimes) → pas de
 * dérive flottante. Fonction PURE (testable).
 */
export function allouerRemboursement(
  payees: { id: string; remb: number; numero_echeance: number | null }[],
  cibleCents: number,
): { id: string; part: number }[] {
  const ordered = [...payees].sort(
    (a, b) => (b.numero_echeance ?? 0) - (a.numero_echeance ?? 0),
  );
  const out: { id: string; part: number }[] = [];
  let reste = Math.max(0, Math.round(cibleCents));
  for (const e of ordered) {
    if (reste <= 0) break;
    const cap = Math.round(Number(e.remb) * 100);
    const part = Math.min(reste, cap);
    if (part > 0) {
      out.push({ id: e.id, part });
      reste -= part;
    }
  }
  return out;
}

/** Marque l'échéance liée à un PaymentIntent en échec + statut adhérent. */
export async function marquerEcheanceEchec(
  paymentIntentId: string,
  message: string,
  code?: string | null,
  supabaseArg?: SupabaseClient,
): Promise<void> {
  const supabase = supabaseArg ?? getSupabaseAdmin();
  const paiement = exigerData(
    await supabase
      .from("paiements")
      .select("id, adherent_id, montant, date_prevue, numero_echeance")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .maybeSingle(),
    "marquerEcheanceEchec: lecture paiement",
  );
  if (!paiement) return;
  await supabase.from("paiements").update({ statut: "echec" }).eq("id", paiement.id);
  // Détails de l'erreur (hors statut) ; statut_paiement est DÉRIVÉ par recalcul.
  await supabase
    .from("adherents")
    .update({ derniere_erreur_stripe: message, derniere_erreur_code: code ?? null })
    .eq("id", paiement.adherent_id);
  await recalculerEtatPaiement(paiement.adherent_id, supabase); // → 'echec_paiement' (ligne echec)

  // Mails (adhérent + admin), CLAIM-THEN-SEND idempotent → jamais de double
  // envoi même si l'échec est aussi posé par le catch du cron.
  const adh = exigerData(
    await supabase
      .from("adherents")
      .select("prenom, nom, email, nb_echeances")
      .eq("id", paiement.adherent_id)
      .maybeSingle(),
    "marquerEcheanceEchec: lecture adhérent (mail)",
  );
  if (adh) {
    await notifierEchecPaiement(supabase, {
      paiementId: paiement.id,
      adherentId: paiement.adherent_id,
      prenom: adh.prenom,
      nom: adh.nom,
      email: adh.email,
      montant: Number(paiement.montant || 0),
      date: paiement.date_prevue,
      numero: paiement.numero_echeance,
      nbEcheances: adh.nb_echeances,
      message,
      code: code ?? null,
    });
  }
}

/**
 * Prélève une échéance en attente via la carte enregistrée (off_session).
 * Utilisé par le job (cron) et par la relance manuelle admin.
 */
export async function chargerEcheance(
  paiementId: string,
  supabaseArg?: SupabaseClient,
): Promise<{ ok: boolean; status?: string; error?: string }> {
  const supabase = supabaseArg ?? getSupabaseAdmin();
  // CRITIQUE (prélèvement) : une requête EN ÉCHEC ne doit pas passer pour
  // « échéance introuvable » (qui masquerait un débit à faire). exigerData lève.
  const p = exigerData(
    await supabase.from("paiements").select("*").eq("id", paiementId).maybeSingle(),
    "chargerEcheance: lecture échéance",
  );
  if (!p) return { ok: false, error: "Échéance introuvable." };
  // Garde-fou : déjà payée → on ne reprélève jamais.
  if (p.statut === "paye") return { ok: true, status: "succeeded" };

  const a = exigerData(
    await supabase
      .from("adherents")
      .select("id, stripe_customer_id, prenom, nom, email, nb_echeances")
      .eq("id", p.adherent_id)
      .maybeSingle(),
    "chargerEcheance: lecture adhérent",
  );
  if (!a?.stripe_customer_id) {
    return { ok: false, error: "Aucun client Stripe associé." };
  }

  const stripe = getStripe();
  const customer = (await stripe.customers.retrieve(
    a.stripe_customer_id,
  )) as Stripe.Customer;
  const pm = customer.invoice_settings?.default_payment_method as
    | string
    | undefined;
  if (!pm) return { ok: false, error: "Aucune carte enregistrée." };

  // CLAIM atomique : on s'approprie la ligne AVANT tout débit, en passant
  // 'en_attente' (ou un 'en_cours' resté bloqué par un run précédent interrompu)
  // → 'en_cours'. Si une autre exécution l'a déjà prise (ou qu'un PI est déjà
  // rattaché), on n'a rien à faire → pas de double-prélèvement.
  const { data: claimed } = await supabase
    .from("paiements")
    .update({ statut: "en_cours" })
    .eq("id", p.id)
    .in("statut", ["en_attente", "en_cours"])
    .is("stripe_payment_intent_id", null)
    .select("id")
    .maybeSingle();
  if (!claimed) {
    return {
      ok: false,
      error: "Échéance déjà en cours de traitement ou non éligible.",
    };
  }

  try {
    const pi = await stripe.paymentIntents.create(
      {
        amount: Math.round(Number(p.montant) * 100),
        currency: "eur",
        customer: a.stripe_customer_id,
        payment_method: pm,
        off_session: true,
        confirm: true,
        description: `Échéance ${p.numero_echeance ?? ""}`,
        metadata: {
          adherentId: a.id,
          paiementId: p.id,
          numero: String(p.numero_echeance ?? ""),
        },
      },
      // Idempotence : reprendre CETTE échéance à CETTE date prévue (ex. claim
      // bloqué relancé au run suivant) NE peut PAS redébiter — Stripe renvoie le
      // même PaymentIntent au lieu d'en créer un second.
      { idempotencyKey: `echeance-${p.id}-${p.date_prevue ?? "x"}` },
    );
    await supabase
      .from("paiements")
      .update({
        stripe_payment_intent_id: pi.id,
        // Succès → 'paye'. Sinon on relâche le claim ('en_attente') ; le PI étant
        // désormais rattaché, le cron ne le reprendra pas (anti-double).
        statut: pi.status === "succeeded" ? "paye" : "en_attente",
        ...(pi.status === "succeeded"
          ? { date_paiement: new Date().toISOString() }
          : {}),
      })
      .eq("id", p.id);

    if (pi.status === "succeeded") {
      await marquerEcheancePayee(pi.id);
      return { ok: true, status: "succeeded" };
    }
    return { ok: true, status: pi.status };
  } catch (e) {
    const err = e as {
      message?: string;
      code?: string;
      decline_code?: string;
      raw?: { payment_intent?: { id?: string }; code?: string; decline_code?: string };
    };
    const message = err?.message || "Échec du prélèvement.";
    const code =
      err?.decline_code ||
      err?.raw?.decline_code ||
      err?.code ||
      err?.raw?.code ||
      null;
    const piId = err?.raw?.payment_intent?.id;
    await supabase
      .from("paiements")
      .update({ statut: "echec", ...(piId ? { stripe_payment_intent_id: piId } : {}) })
      .eq("id", p.id);
    // Détails de l'erreur (hors statut) ; statut_paiement est DÉRIVÉ par recalcul.
    await supabase
      .from("adherents")
      .update({ derniere_erreur_stripe: message, derniere_erreur_code: code })
      .eq("id", a.id);
    await recalculerEtatPaiement(a.id, supabase); // → 'echec_paiement' (ligne echec)
    await notifierEchecPaiement(supabase, {
      paiementId: p.id,
      adherentId: a.id,
      prenom: a.prenom,
      nom: a.nom,
      email: a.email,
      montant: Number(p.montant || 0),
      date: p.date_prevue,
      numero: p.numero_echeance,
      nbEcheances: a.nb_echeances,
      message,
      code,
    });
    return { ok: false, error: message };
  }
}
