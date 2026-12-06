// [025] Recalcul d'échéancier (espèces sur carte) — helpers purs.
// Exécuter : npx tsx scripts/test-echeancier-mixte.mts
import {
  repartirEgal,
  maxEcheances,
  modeRepartir,
  modeReduire,
  ecartCents,
  validerPersonnalise,
  type LigneEcheancier,
} from "../lib/echeancier-mixte";

let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};

const DEMAIN = "2026-12-10";
const restantes2 = [
  { id: "e1", numero: 1, date: "2027-01-05" },
  { id: "e2", numero: 2, date: "2027-02-05" },
];

console.log("\n== repartirEgal : la dernière absorbe l'écart ==");
check("100 € / 3 = 33,33 + 33,33 + 33,34", JSON.stringify(repartirEgal(10000, 3)) === JSON.stringify([3333, 3333, 3334]), repartirEgal(10000, 3));
check("50 € / 2 = 25 + 25", JSON.stringify(repartirEgal(5000, 2)) === JSON.stringify([2500, 2500]));
check("somme toujours = total", repartirEgal(10000, 3).reduce((a, b) => a + b, 0) === 10000);

console.log("\n== 100 € sur 2 échéances, 50 € en espèces ==");
// reste dû = 100 €, espèces 50 € → newTotal = 50 €.
const a = modeRepartir(restantes2, 5000, 50);
check("mode a : 2 × 25 €", JSON.stringify(a.lignes.map((l) => l.montantCents)) === JSON.stringify([2500, 2500]), a.lignes);
check("mode a : dates/numéros conservés", a.lignes[0].date === "2027-01-05" && a.lignes[1].numero === 2);
const b = modeReduire(restantes2, 1, 5000);
check("mode b (k=1) : 1 × 50 €", JSON.stringify(b.lignes.map((l) => l.montantCents)) === JSON.stringify([5000]), b.lignes);
check("mode b : la 2e échéance est annulée", b.annuleIds.length === 1 && b.annuleIds[0] === "e2");

console.log("\n== Échéance sous le minimum (0,50 €) → proposer le mode b ==");
// newTotal = 0,80 € sur 2 → 2 × 0,40 € < 0,50 € → sousMinimum.
const sub = modeRepartir(restantes2, 80, 50);
check("mode a signale sousMinimum", sub.sousMinimum === true, sub);
check("maxEcheances(0,80 €, 0,50 €) = 1", maxEcheances(80, 50) === 1);
const subB = modeReduire(restantes2, 1, 80);
check("mode b (k=1) : 1 × 0,80 € (>= min)", subB.lignes[0].montantCents === 80 && subB.lignes[0].montantCents >= 50);

console.log("\n== Espèces couvrent tout le reste dû → soldé, aucune échéance ==");
const solde = modeRepartir(restantes2, 0, 50);
check("mode a : aucune échéance", solde.lignes.length === 0);
const soldeB = modeReduire(restantes2, 2, 0);
check("mode b : toutes annulées", soldeB.lignes.length === 0 && soldeB.annuleIds.length === 2);

console.log("\n== Personnaliser : somme exacte, min, dates ==");
const ciblePerso = 6000; // 60 €
const bon: LigneEcheancier[] = [
  { id: "e1", numero: 1, montantCents: 3000, date: "2027-01-05" },
  { id: "e2", numero: 2, montantCents: 3000, date: "2027-02-05" },
];
check("somme exacte → ok", validerPersonnalise(bon, ciblePerso, 50, DEMAIN).ok === true);
check("ecartCents = 0 quand exact", ecartCents(bon, ciblePerso) === 0);
const faux = [{ ...bon[0], montantCents: 2500 }, bon[1]];
const rFaux = validerPersonnalise(faux, ciblePerso, 50, DEMAIN);
check("somme différente → refus", rFaux.ok === false);
check("écart annoncé", ecartCents(faux, ciblePerso) === -500);
const passe = [{ id: "e1", numero: 1, montantCents: 6000, date: "2020-01-01" }];
check("date passée → refus", validerPersonnalise(passe, ciblePerso, 50, DEMAIN).ok === false);
const ordre: LigneEcheancier[] = [
  { id: "e1", numero: 1, montantCents: 3000, date: "2027-03-05" },
  { id: "e2", numero: 2, montantCents: 3000, date: "2027-02-05" }, // avant la 1re
];
check("ordre non conservé → refus", validerPersonnalise(ordre, ciblePerso, 50, DEMAIN).ok === false);
const sousMin = [{ id: "e1", numero: 1, montantCents: 30, date: "2027-01-05" }, { id: "e2", numero: 2, montantCents: 5970, date: "2027-02-05" }];
check("une échéance < min → refus", validerPersonnalise(sousMin, ciblePerso, 50, DEMAIN).ok === false);
check("cible 0 mais lignes présentes → refus", validerPersonnalise(bon, 0, 50, DEMAIN).ok === false);
check("cible 0 et aucune ligne → ok", validerPersonnalise([], 0, 50, DEMAIN).ok === true);

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
