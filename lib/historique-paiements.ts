// ============================================================================
// [025] HISTORIQUE des paiements — une ligne par encaissement, libellé DÉRIVÉ
// automatiquement (jamais écrit à la main). SOURCE UNIQUE fiche admin + espace
// adhérent (sans les notes internes). Pur, testable.
// ============================================================================
import { libelleSupplement, labelFormuleCle } from "./changement-formule";
import type { FormuleCle } from "./pricing";

export type PaiementHisto = {
  id: string;
  montant: number;
  montant_rembourse?: number | null;
  statut: string;
  numero_echeance: number | null;
  changement_id?: string | null;
  stripe_payment_intent_id?: string | null;
  date_paiement?: string | null;
  date_prevue?: string | null;
};

export type ChangementHisto = {
  id: string;
  ancienne_formule: string | null;
  nouvelle_formule: string | null;
  paiement_id?: string | null;
  created_at?: string | null;
};

export type LigneHistorique = {
  date: string | null;
  montantEuros: number;
  mode: "carte" | "carte_nx" | "especes";
  libelle: string;
  remboursement?: boolean;
};

// Mode d'une ligne : carte si un PaymentIntent est rattaché (fractionné → carte_nx),
// sinon espèces (ligne sans carte).
function modeDe(p: PaiementHisto, nbEcheances: number): LigneHistorique["mode"] {
  if (!p.stripe_payment_intent_id) return "especes";
  return p.numero_echeance != null && nbEcheances > 1 ? "carte_nx" : "carte";
}

/**
 * Construit l'historique trié par date (ascendante). Libellés :
 *  - échéance carte : « Cotisation {formule} » (1 fois) ou « Échéance k/N » (fractionné) ;
 *  - versement espèces de cotisation : « Versement espèces » ;
 *  - supplément (ligne liée à un changement) : « Supplément : {ajout/retrait de …} » ;
 *  - remboursement : ligne séparée « Remboursement » (montant négatif).
 */
export function construireHistoriquePaiements(params: {
  paiements: PaiementHisto[];
  changements: ChangementHisto[];
  nbEcheances: number;
  formuleActuelle: FormuleCle | null; // formule du dossier aujourd'hui (repli)
}): LigneHistorique[] {
  const { paiements, changements, nbEcheances, formuleActuelle } = params;
  // Index : ligne de paiement -> changement (par changement_id OU paiement_id lié).
  const parChangementId = new Map<string, ChangementHisto>();
  const parPaiementId = new Map<string, ChangementHisto>();
  for (const c of changements) {
    parChangementId.set(c.id, c);
    if (c.paiement_id) parPaiementId.set(c.paiement_id, c);
  }
  const supplementDe = (p: PaiementHisto): ChangementHisto | null =>
    (p.changement_id ? parChangementId.get(p.changement_id) : null) ?? parPaiementId.get(p.id) ?? null;

  // Changements triés par date (pour retrouver la formule en vigueur à une date).
  const changementsTries = [...changements]
    .filter((c) => c.created_at)
    .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
  // Formule EN VIGUEUR à une date = ancienne_formule du PREMIER changement
  // postérieur à cette date ; sinon la formule actuelle du dossier.
  const formuleEnVigueur = (dateISO: string | null): FormuleCle | null => {
    if (dateISO) {
      const suivant = changementsTries.find((c) => (c.created_at ?? "") > dateISO);
      if (suivant && suivant.ancienne_formule) return suivant.ancienne_formule as FormuleCle;
    }
    return formuleActuelle;
  };

  const lignes: LigneHistorique[] = [];
  for (const p of paiements) {
    if (p.statut !== "paye" && p.statut !== "rembourse") continue; // seulement les encaissements
    const mode = modeDe(p, nbEcheances);
    const sup = supplementDe(p);
    const date = p.date_paiement ?? p.date_prevue ?? null;
    let libelle: string;
    if (sup) {
      libelle = `Supplément : ${libelleSupplement((sup.ancienne_formule ?? "") as FormuleCle, (sup.nouvelle_formule ?? "") as FormuleCle)}`;
    } else if (p.numero_echeance != null) {
      // Cotisation : libellé de la formule EN VIGUEUR à la date du paiement (pas
      // la formule actuelle) ; échéance fractionnée → « Échéance k/N ».
      libelle = nbEcheances > 1 ? `Échéance ${p.numero_echeance}/${nbEcheances}` : `Cotisation ${labelFormuleCle(formuleEnVigueur(date))}`;
    } else {
      libelle = "Versement espèces";
    }
    lignes.push({ date, montantEuros: Math.round(Number(p.montant || 0) * 100) / 100, mode, libelle });
    // Remboursement éventuel (ligne distincte).
    const remb = Math.round(Number(p.montant_rembourse || 0) * 100) / 100;
    if (remb > 0) {
      lignes.push({ date: p.date_paiement ?? null, montantEuros: -remb, mode, libelle: "Remboursement", remboursement: true });
    }
  }
  // Tri chronologique (dates nulles en dernier).
  return lignes.sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    return a.date.localeCompare(b.date);
  });
}

/** Libellé lisible du mode pour l'affichage. */
export function libelleMode(mode: LigneHistorique["mode"]): string {
  return mode === "especes" ? "Espèces" : mode === "carte_nx" ? "Carte (plusieurs fois)" : "Carte";
}
