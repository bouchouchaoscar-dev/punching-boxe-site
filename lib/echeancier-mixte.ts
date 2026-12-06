// ============================================================================
// [025] Recalcul de l'échéancier restant d'un dossier CARTE après un encaissement
// ESPÈCES (ou une simple modification). Helpers PURS (centimes, aucune I/O), le
// serveur reste autoritaire. Trois modes : répartir / réduire / personnaliser.
// Dates validées par lib/decalage-echeances (réutilisé : >= demain, ordre conservé).
// ============================================================================
import { validerNouvellesDates, type NouvelleDate } from "./decalage-echeances";

export type EcheanceModifiable = {
  id: string;
  numero: number;
  montantCents: number;
  date: string; // ISO
  statut: string; // 'en_attente' | 'echec'
  pid: string | null; // PaymentIntent (échec) à neutraliser avant réécriture
};

export type LigneEcheancier = { id: string | null; numero: number; montantCents: number; date: string };

const r2 = (cents: number) => Math.round(cents);

/**
 * Répartit `totalCents` à parts ÉGALES sur `n` échéances : chacune = floor(total/n),
 * la DERNIÈRE absorbe l'écart d'arrondi (100 € / 3 = 33,33 + 33,33 + 33,34).
 */
export function repartirEgal(totalCents: number, n: number): number[] {
  const total = Math.max(0, r2(totalCents));
  if (n <= 0) return [];
  const base = Math.floor(total / n);
  const parts = Array.from({ length: n }, () => base);
  parts[n - 1] = total - base * (n - 1); // la dernière absorbe le reste
  return parts;
}

/** Nombre MAX d'échéances pour que chacune atteigne le minimum (>=1 si total>=min). */
export function maxEcheances(totalCents: number, minCents: number): number {
  if (totalCents <= 0) return 0;
  return Math.max(1, Math.floor(totalCents / Math.max(1, minCents)));
}

/**
 * Mode (a) RÉPARTIR : mêmes dates, même nombre, reste réparti à parts égales.
 * Renvoie aussi `sousMinimum` si une part tombe sous le minimum Stripe (→ l'appelant
 * proposera le mode (b)). totalCents = 0 → aucune échéance (dossier soldé).
 */
export function modeRepartir(
  restantes: { id: string; numero: number; date: string }[],
  newTotalCents: number,
  minCents: number,
): { lignes: LigneEcheancier[]; sousMinimum: boolean } {
  if (newTotalCents <= 0) return { lignes: [], sousMinimum: false };
  const parts = repartirEgal(newTotalCents, restantes.length);
  const lignes = restantes.map((e, i) => ({ id: e.id, numero: e.numero, montantCents: parts[i], date: e.date }));
  const sousMinimum = parts.some((p) => p > 0 && p < minCents);
  return { lignes, sousMinimum };
}

/**
 * Mode (b) RÉDUIRE : on garde les `kGardees` PREMIÈRES échéances (dates d'origine),
 * reste réparti à parts égales sur elles ; les suivantes sont supprimées (annulées).
 */
export function modeReduire(
  restantes: { id: string; numero: number; date: string }[],
  kGardees: number,
  newTotalCents: number,
): { lignes: LigneEcheancier[]; annuleIds: string[] } {
  if (newTotalCents <= 0) return { lignes: [], annuleIds: restantes.map((e) => e.id) };
  const k = Math.max(1, Math.min(kGardees, restantes.length));
  const gardees = restantes.slice(0, k);
  const annulees = restantes.slice(k);
  const parts = repartirEgal(newTotalCents, k);
  return {
    lignes: gardees.map((e, i) => ({ id: e.id, numero: e.numero, montantCents: parts[i], date: e.date })),
    annuleIds: annulees.map((e) => e.id),
  };
}

/** Écart (en centimes) entre la somme d'un échéancier personnalisé et la cible. */
export function ecartCents(lignes: { montantCents: number }[], cibleCents: number): number {
  const somme = lignes.reduce((s, l) => s + r2(l.montantCents), 0);
  return somme - r2(cibleCents);
}

/**
 * Valide un échéancier PERSONNALISÉ (mode c) côté serveur :
 *  - somme EXACTEMENT égale au reste (après espèces) ;
 *  - chaque montant >= minimum Stripe ;
 *  - dates >= demain, ordre conservé (réutilise validerNouvellesDates).
 * totalCents = 0 → l'échéancier doit être vide (dossier soldé).
 */
export function validerPersonnalise(
  lignes: LigneEcheancier[],
  cibleCents: number,
  minCents: number,
  demainISO: string,
): { ok: true } | { ok: false; error: string } {
  if (r2(cibleCents) === 0) {
    return lignes.length === 0 ? { ok: true } : { ok: false, error: "Le reste est soldé par les espèces : l'échéancier doit être vide." };
  }
  if (lignes.length === 0) return { ok: false, error: "Ajoutez au moins une échéance." };
  const ec = ecartCents(lignes, cibleCents);
  if (ec !== 0) return { ok: false, error: `La somme des échéances doit être égale au reste dû (écart de ${(ec / 100).toFixed(2).replace(".", ",")} €).` };
  for (const l of lignes) {
    if (r2(l.montantCents) < minCents) {
      return { ok: false, error: `Chaque échéance doit être d'au moins ${(minCents / 100).toFixed(2).replace(".", ",")} €.` };
    }
  }
  const dates: NouvelleDate[] = lignes.map((l, i) => ({ numero: i + 1, iso: l.date }));
  return validerNouvellesDates(dates, demainISO);
}
