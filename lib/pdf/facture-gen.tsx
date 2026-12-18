import { renderToBuffer } from "@react-pdf/renderer";
import { getSupabaseAdmin, exigerData } from "@/lib/supabase";
import { estPaiementSolde, paiementIncoherent } from "@/lib/paiement";
import { TARIFS, type FormuleCle } from "@/lib/pricing";
import { libelleSupplement } from "@/lib/changement-formule";
import {
  FactureDoc,
  type FactureData,
  type FactureEcheance,
} from "./Facture";
import type { Adherent, Paiement } from "@/lib/types";

// SOURCE UNIQUE du document facture/attestation : chargement des données
// (montants/état relus en base = serveur autoritaire), ventilation, rendu PDF.
// Partagée par l'espace adhérent ET l'admin ; l'AUTH est déléguée à l'appelant
// via `authorize` (l'adhérent restreint à son dossier ; l'admin déjà gardé).

export type FactureResult =
  | { ok: true; buffer: Buffer; filename: string; solde: boolean }
  | { ok: false; status: number; error: string };

export async function construireFacturePdf(
  adherentId: string,
  authorize?: (a: Adherent) => boolean,
): Promise<FactureResult> {
  if (!adherentId) return { ok: false, status: 400, error: "adherentId requis." };

  const supabase = getSupabaseAdmin();

  // Chargement autoritaire (montants/état relus en base). Une lecture EN ÉCHEC ne
  // doit JAMAIS produire une facture incomplète ou à montant faux : exigerData
  // lève, et on renvoie une erreur LISIBLE (500) au lieu d'un PDF erroné.
  let a: Adherent;
  let paiements: Pick<
    Paiement,
    "montant" | "statut" | "numero_echeance" | "date_prevue" | "date_paiement"
  >[];
  try {
    const data = exigerData(
      await supabase.from("adherents").select("*").eq("id", adherentId).maybeSingle(),
      "facture: lecture adhérent",
    );
    if (!data) return { ok: false, status: 404, error: "Dossier introuvable." };
    a = data as Adherent;

    // Autorisation (avant tout rendu) : politique fournie par l'appelant.
    if (authorize && !authorize(a)) {
      return { ok: false, status: 403, error: "Accès refusé." };
    }

    // Échéances numérotées (détail fractionné).
    const pRows = exigerData(
      await supabase
        .from("paiements")
        .select("montant, statut, numero_echeance, date_prevue, date_paiement")
        .eq("adherent_id", adherentId)
        .not("numero_echeance", "is", null)
        .order("numero_echeance", { ascending: true }),
      "facture: lecture échéances",
    );
    paiements = (pRows ?? []) as Pick<
      Paiement,
      "montant" | "statut" | "numero_echeance" | "date_prevue" | "date_paiement"
    >[];
  } catch (e) {
    console.error("Facture PDF:", e);
    return {
      ok: false,
      status: 500,
      error: "Impossible de générer le document pour le moment. Merci de réessayer dans un instant.",
    };
  }

  const echeancesReglees: FactureEcheance[] = paiements
    .filter((p) => p.statut === "paye")
    .map((p) => ({
      numero: p.numero_echeance ?? null,
      montant: Number(p.montant || 0),
      date: p.date_paiement ?? null,
    }));
  const echeancesAVenir: FactureEcheance[] = paiements
    .filter((p) => p.statut !== "paye" && p.statut !== "rembourse")
    .map((p) => ({
      numero: p.numero_echeance ?? null,
      montant: Number(p.montant || 0),
      date: p.date_prevue ?? null,
    }));

  // [025] Versements ESPÈCES de la COTISATION (numéro null, sans carte, payés,
  // changement_id null) : un fractionné carte peut être réglé en partie en espèces.
  const cashFull = await supabase
    .from("paiements")
    .select("montant, date_paiement, changement_id")
    .eq("adherent_id", adherentId)
    .is("numero_echeance", null)
    .is("stripe_payment_intent_id", null)
    .eq("statut", "paye")
    .order("date_paiement", { ascending: false });
  const cashRows = (cashFull.error
    ? ((await supabase.from("paiements").select("montant, date_paiement").eq("adherent_id", adherentId).is("numero_echeance", null).is("stripe_payment_intent_id", null).eq("statut", "paye").order("date_paiement", { ascending: false })).data ?? []).map((r) => ({ ...r, changement_id: null }))
    : (cashFull.data ?? [])) as Record<string, unknown>[];
  const cashCotisation = cashRows.filter((r) => ((r.changement_id as string | null) ?? null) === null);
  const cashCotisationEuros = Math.round(cashCotisation.reduce((s, r) => s + Number(r.montant || 0), 0) * 100) / 100;
  const aDesEspeces = cashCotisation.length > 0;

  // « Soldé » = état RÉEL des échéances (pas le seul statut_paiement, qui peut
  // être faussé sur certains fractionnés) :
  //   - comptant CARTE (1x) → soldé UNIQUEMENT si l'encaissement réel est reflété
  //     (pas de faux « payé » : on exclut l'incohérence carte 1x 'paye' sans
  //     encaissement via paiementIncoherent). Aligne le comptant sur le fractionné.
  //   - espèces payé → estPaiementSolde (confirme_especes ; paiementIncoherent
  //     ne cible que la carte, donc n'affecte pas les espèces).
  //   - fractionné → soldé UNIQUEMENT si toutes les échéances sont réglées
  //     (echeances_payees >= nb_echeances). Sinon → attestation (détail restant).
  const nbEch = a.nb_echeances || 1;
  const fractionne = nbEch > 1;
  // [025] Un fractionné peut être soldé en MIXTE (carte + espèces) : toutes les
  // échéances carte ne sont alors pas « payées », mais le statut dérivé l'est.
  const solde = fractionne
    ? (a.echeances_payees ?? 0) >= nbEch || estPaiementSolde(a)
    : estPaiementSolde(a) && !paiementIncoherent(a);

  // Disponibilité : soldé OU au moins une échéance réellement encaissée OU un
  // versement espèces encaissé (dossier mixte réglé en partie en espèces).
  if (!solde && echeancesReglees.length === 0 && cashCotisationEuros === 0) {
    return {
      ok: false,
      status: 403,
      error: "Aucun paiement validé pour ce dossier.",
    };
  }

  // Ventilation exacte (détail non stocké) : frais d'adhésion = TARIFS.adhesion
  // si nouveau membre (source unique), cotisation = total − adhésion.
  const montantTotal = Number(a.montant_total || 0);
  const adhesion = a.nouveau_membre ? TARIFS.adhesion : 0;
  const cotisation = Math.round((montantTotal - adhesion) * 100) / 100;
  let regleAJour = solde
    ? montantTotal
    : // Non soldé : échéances carte réglées + espèces de la cotisation (mixte).
      Math.round(
        (echeancesReglees.reduce((sum, e) => sum + e.montant, 0) + cashCotisationEuros) * 100,
      ) / 100;

  // [018] Suppléments « changement de formule » : lignes distinctes + inclusion
  // des suppléments ENCAISSÉS dans le total réglé. Tolérant si la table est absente.
  let supplements: { label: string; montant: number; paye: boolean }[] = [];
  try {
    const { data: chs } = await supabase
      .from("changements_formule")
      .select("id, ancienne_formule, nouvelle_formule, montant_cents, mode_reglement, paiement_id, created_at")
      .eq("dossier_id", adherentId)
      .eq("statut", "actif");
    // Suppléments SÉPARÉS (cas b) : mode de règlement propre (a_regler/especes/carte).
    // Les changements FUSIONNÉS dans montant_total (cas a, mode null) sont déjà dans
    // la cotisation → pas de double-ligne. [020] L'encaissé = somme des versements.
    const chRows = (chs ?? []).filter((c) => {
      const m = c.mode_reglement as string | null;
      return Math.round(Number(c.montant_cents || 0)) > 0 && (m === "a_regler" || m === "especes" || m === "carte");
    });
    // Lignes paiements « supplément » (numéro null) avec montant + rattachement (tolérant).
    const full = await supabase
      .from("paiements")
      .select("id, statut, montant, changement_id")
      .eq("adherent_id", adherentId)
      .is("numero_echeance", null);
    const supRows: { id: string; statut: string; montant: number; changement_id: string | null }[] = full.error
      ? (((await supabase.from("paiements").select("id, statut, montant").eq("adherent_id", adherentId).is("numero_echeance", null)).data ?? []) as Record<string, unknown>[]).map((p) => ({ id: p.id as string, statut: p.statut as string, montant: Number(p.montant || 0), changement_id: null }))
      : ((full.data ?? []) as Record<string, unknown>[]).map((p) => ({ id: p.id as string, statut: p.statut as string, montant: Number(p.montant || 0), changement_id: (p.changement_id as string | null) ?? null }));
    const encaisseCents = (chId: string, paiementId: string | null) => {
      let c2 = 0;
      for (const p of supRows) {
        if (p.statut !== "paye") continue;
        if (p.changement_id === chId || (p.changement_id == null && p.id === paiementId)) c2 += Math.round(p.montant * 100);
      }
      return c2;
    };
    let supEncaisse = 0;
    supplements = chRows.map((c) => {
      // Libellé DÉRIVÉ de la différence de disciplines (jamais écrit à la main).
      const label = `Supplément — ${libelleSupplement((c.ancienne_formule ?? "") as FormuleCle, (c.nouvelle_formule ?? "") as FormuleCle)}`;
      const duCents = Math.round(Number(c.montant_cents || 0));
      const encCents = Math.min(duCents, encaisseCents(c.id as string, (c.paiement_id as string | null) ?? null));
      supEncaisse += encCents / 100;
      return { label, montant: duCents / 100, paye: encCents >= duCents };
    });
    regleAJour = Math.round((regleAJour + supEncaisse) * 100) / 100;
  } catch {
    /* table 018 absente → pas de supplément (rien ne casse) */
  }

  // Libellé lisible du mode de règlement (jamais la valeur brute "stripe_3x").
  // [025] N-agnostique : le nombre vient de nb_echeances (mis à jour après une
  // réduction), et on suffixe « et espèces » pour un fractionné réglé en mixte.
  const nbEchLabel = a.nb_echeances || 1;
  const estCarteN = a.mode_paiement !== "especes" && a.mode_paiement !== "stripe_1x" && !!a.mode_paiement && nbEchLabel > 1;
  const modePaiement =
    a.mode_paiement === "especes"
      ? "Espèces"
      : a.mode_paiement === "stripe_1x"
        ? "Carte bancaire"
        : estCarteN
          ? `Carte bancaire — paiement en ${nbEchLabel} fois${aDesEspeces ? " et espèces" : ""}`
          : a.mode_paiement
            ? "Carte bancaire"
            : "Non précisé";

  // Date d'ENCAISSEMENT RÉEL (jamais la date d'inscription) :
  //  - espèces → [020] date du DERNIER versement encaissé (encaissement possible en
  //    plusieurs fois) ; à défaut engage_at (ancien modèle 1 seul versement).
  //  - carte 1x / fractionné soldé → dernière date_paiement réelle des échéances réglées
  //    (le fractionné n'est acquitté qu'à la dernière échéance payée).
  const datesReglees = echeancesReglees
    .map((e) => e.date)
    .filter((d): d is string => !!d)
    .sort();
  // Dernier versement espèces de la cotisation (déjà chargé, trié desc).
  const dernierVersementEspeces = (cashCotisation[0]?.date_paiement as string) ?? null;
  const dateEncaissementIso =
    a.mode_paiement === "especes"
      ? (dernierVersementEspeces ?? a.engage_at ?? null)
      : // [025] Carte (éventuellement mixte) → la plus récente entre la dernière
        // échéance carte réglée et le dernier versement espèces.
        [datesReglees[datesReglees.length - 1] ?? null, dernierVersementEspeces]
          .filter((d): d is string => !!d)
          .sort()
          .pop() ?? null;
  let datePaiement = "";
  if (dateEncaissementIso) {
    const d = new Date(dateEncaissementIso);
    if (!isNaN(d.getTime())) datePaiement = new Intl.DateTimeFormat("fr-FR").format(d); // JJ/MM/AAAA
  }

  const factureData: FactureData = {
    prenom: a.prenom,
    nom: a.nom,
    saison: a.saison,
    solde,
    montantTotal,
    cotisation,
    adhesion,
    fractionne,
    nbEcheances: a.nb_echeances || 1,
    modePaiement,
    datePaiement,
    regleAJour,
    echeancesReglees,
    echeancesAVenir,
    date: new Intl.DateTimeFormat("fr-FR", { dateStyle: "long" }).format(
      new Date(),
    ),
    // Période (dossier à tarif/durée libres) — affichée si présente.
    dateDebut: a.tarif_libre ? a.date_debut : null,
    dateFin: a.tarif_libre ? a.date_fin : null,
    // [018] Lignes de supplément « changement de formule ».
    supplements,
  };

  const buffer = await renderToBuffer(<FactureDoc data={factureData} />);
  const type = solde ? "facture" : "attestation";
  const filename = `${type}-punching-boxe-${a.saison}.pdf`;
  return { ok: true, buffer, filename, solde };
}
