// ============================================================================
// [025] TOTAL dérivé d'un dossier — SOURCE UNIQUE (fiche, liste, espace adhérent,
// facture, attestation). Le montant_total stocké reste la COTISATION (cas b : il
// ne bouge jamais, le modèle en dépend). Le total réel = cotisation + suppléments
// de changement de formule (séparés, cas b, hors « offert ») − remboursements.
// Pur, testable, aucune I/O.
// ============================================================================
import { libelleSupplement } from "./changement-formule";
import type { FormuleCle } from "./pricing";

export type SupplementLigne = { label: string; montantEuros: number };
export type DetailTotal = {
  cotisation: number;
  supplements: SupplementLigne[];
  supplementsTotal: number;
  remboursements: number;
  total: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

// Un changement est-il un SUPPLÉMENT SÉPARÉ (cas b) qui s'ajoute au total ?
//  - statut non annulé ;
//  - montant > 0 ;
//  - mode de règlement propre (a_regler / especes / carte) — EXCLUT « offert » et
//    les cas a (fusionnés dans montant_total, mode_reglement null).
function estSupplementSepare(c: { statut: string | null; montant_cents: number | null; mode_reglement: string | null }): boolean {
  const m = c.mode_reglement;
  return c.statut !== "annule" && Math.round(Number(c.montant_cents || 0)) > 0 && (m === "a_regler" || m === "especes" || m === "carte");
}

export type ChangementTotal = {
  ancienne_formule: string | null;
  nouvelle_formule: string | null;
  montant_cents: number | null;
  mode_reglement: string | null;
  statut: string | null;
};

/** Lignes de suppléments actives (cas b, hors offerts), libellé dérivé des disciplines. */
export function supplementsActifs(changements: ChangementTotal[]): SupplementLigne[] {
  return changements
    .filter(estSupplementSepare)
    .map((c) => ({
      label: libelleSupplement((c.ancienne_formule ?? "") as FormuleCle, (c.nouvelle_formule ?? "") as FormuleCle),
      montantEuros: round2(Number(c.montant_cents || 0) / 100),
    }));
}

/**
 * Total RÉEL d'un dossier = cotisation (montant_total stocké) + suppléments séparés
 * actifs (hors offerts) − remboursements. Renvoie le détail pour l'affichage
 * « Cotisation 460 € + Supplément (ajout de la préparation physique) 70 € = 530 € ».
 */
export function totalDossier(params: {
  cotisation: number;
  changements: ChangementTotal[];
  remboursements?: number;
}): DetailTotal {
  const cotisation = round2(Number(params.cotisation || 0));
  const supplements = supplementsActifs(params.changements);
  const supplementsTotal = round2(supplements.reduce((s, x) => s + x.montantEuros, 0));
  const remboursements = round2(Number(params.remboursements || 0));
  return {
    cotisation,
    supplements,
    supplementsTotal,
    remboursements,
    total: round2(cotisation + supplementsTotal - remboursements),
  };
}

/** Texte compact du détail : « Cotisation 460 € + Supplément (ajout …) 70 € = 530 € ». */
export function detailTotalTexte(d: DetailTotal, euro: (n: number) => string): string {
  const parts = [`Cotisation ${euro(d.cotisation)}`];
  for (const s of d.supplements) parts.push(`Supplément (${s.label}) ${euro(s.montantEuros)}`);
  if (d.remboursements > 0) parts.push(`Remboursé ${euro(d.remboursements)}`);
  return `${parts.join(" + ").replace("+ Remboursé", "− Remboursé")} = ${euro(d.total)}`;
}
