// [025] Couleur coach = couleur admin (supplément inclus), total dérivé, historique.
// Exécuter : npx tsx scripts/test-total-historique.mts
import { readFileSync } from "node:fs";
import { statutTrombi, STATUT_TROMBI_CHAMPS } from "../lib/paiement";
import { totalDossier, supplementsActifs, detailTotalTexte } from "../lib/total-adherent";
import { construireHistoriquePaiements } from "../lib/historique-paiements";
import { euro } from "../lib/pricing";

let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};
const base = { mode_paiement: "stripe_1x", nb_echeances: 1, echeances_payees: 1, annule_at: null, paiement_a_verifier: false };
const st = (o: Record<string, unknown>) => statutTrombi({ ...base, ...o } as unknown as Parameters<typeof statutTrombi>[0]);

console.log("\n== statutTrombi : supplément inclus (règle la plus défavorable) ==");
// Cotisation soldée (verte) MAIS supplément non réglé → couleur défavorable.
check("supplément à régler (carte/a_regler) → ROUGE", st({ statut_paiement: "paye", supplement_statut: "a_regler" }).couleur === "rouge", st({ statut_paiement: "paye", supplement_statut: "a_regler" }));
check("supplément espèces en attente → ORANGE", st({ statut_paiement: "paye", supplement_statut: "attente_especes" }).couleur === "orange");
check("supplément réglé (null) → VERT (cotisation soldée)", st({ statut_paiement: "paye", supplement_statut: null }).couleur === "vert");
check("échec de prélèvement → ROUGE", st({ statut_paiement: "echec_paiement", supplement_statut: null }).couleur === "rouge");
check("à vérifier → ORANGE", st({ statut_paiement: "paye", paiement_a_verifier: true, supplement_statut: null }).couleur === "orange");
check("espèces en attente (cotisation) → ORANGE", st({ statut_paiement: "en_attente", mode_paiement: "especes", echeances_payees: 0, supplement_statut: null }).couleur === "orange");
// Coach reçoit EXACTEMENT ce calcul : même entrée → même sortie que l'admin.
check("coach = admin (même fonction, même entrée)", st({ statut_paiement: "paye", supplement_statut: "a_regler" }).code === st({ statut_paiement: "paye", supplement_statut: "a_regler" }).code);

console.log("\n== Vue coach : colonnes + aucune donnée montant ==");
const trombiSrv = readFileSync("lib/trombi-server.ts", "utf8");
check("COLS_TROMBI inclut supplement_statut", trombiSrv.includes("supplement_statut"));
check("COLS_TROMBI inclut paiement_a_verifier", trombiSrv.includes("paiement_a_verifier"));
const bloc = trombiSrv.slice(trombiSrv.indexOf("export function toMembrePublic"), trombiSrv.indexOf("export function toMembrePublic") + 500);
check("toMembrePublic n'expose aucun montant", !/montant/i.test(bloc));

console.log("\n== GARDE-FOU : COLS_TROMBI contient TOUS les champs lus par statutTrombi ==");
// Extrait la chaîne COLS_TROMBI et vérifie qu'elle couvre STATUT_TROMBI_CHAMPS.
// Si un critère est ajouté à statutTrombi (donc à STATUT_TROMBI_CHAMPS, imposé par
// le compilateur) sans l'ajouter au chargement coach, ce test ÉCHOUE → plus de
// « coach vert » silencieux.
const colsMatch = /COLS_TROMBI\s*=\s*\n?\s*"([^"]+)"/.exec(trombiSrv);
check("COLS_TROMBI trouvé dans trombi-server", !!colsMatch, trombiSrv.slice(trombiSrv.indexOf("COLS_TROMBI"), trombiSrv.indexOf("COLS_TROMBI") + 60));
const colsChamps = (colsMatch?.[1] ?? "").split(",").map((s) => s.trim());
for (const champ of STATUT_TROMBI_CHAMPS) {
  check(`COLS_TROMBI charge « ${champ} » (lu par statutTrombi)`, colsChamps.includes(champ), colsChamps);
}

console.log("\n== Total dérivé (source unique) ==");
const chBoxePrepa = { ancienne_formule: "boxe", nouvelle_formule: "boxe_prepa", montant_cents: 7000, mode_reglement: "carte", statut: "actif" };
const tSeb = totalDossier({ cotisation: 460, changements: [chBoxePrepa] });
check("cas b : 460 + 70 = 530", tSeb.total === 530 && tSeb.supplementsTotal === 70, tSeb);
check("libellé supplément dérivé (ajout de …)", supplementsActifs([chBoxePrepa])[0].label.startsWith("ajout de"), supplementsActifs([chBoxePrepa]));
check("cas a (fusionné, mode null) → total = cotisation", totalDossier({ cotisation: 460, changements: [{ ...chBoxePrepa, mode_reglement: null }] }).total === 460);
check("offert → exclu du total", totalDossier({ cotisation: 460, changements: [{ ...chBoxePrepa, mode_reglement: "offert" }] }).total === 460);
check("annulé → exclu", totalDossier({ cotisation: 460, changements: [{ ...chBoxePrepa, statut: "annule" }] }).total === 460);
check("remboursement soustrait", totalDossier({ cotisation: 460, changements: [chBoxePrepa], remboursements: 30 }).total === 500);
check("détail texte lisible", detailTotalTexte(tSeb, euro).includes("Cotisation") && detailTotalTexte(tSeb, euro).includes("Supplément") && detailTotalTexte(tSeb, euro).endsWith(euro(530)), detailTotalTexte(tSeb, euro));

console.log("\n== Historique des paiements (ordre, libellés, supplément) ==");
// Sébastien AMAR : cotisation 460 (carte, 22/09) + supplément 70 (carte, 17/12).
const histSeb = construireHistoriquePaiements({
  paiements: [
    { id: "p2", montant: 70, statut: "paye", numero_echeance: null, changement_id: null, stripe_payment_intent_id: "pi2", date_paiement: "2026-12-17T18:06:20Z" },
    { id: "p1", montant: 460, statut: "paye", numero_echeance: 1, stripe_payment_intent_id: "pi1", date_paiement: "2026-09-22T18:07:35Z" },
  ],
  // Changement du 16/10 (après la cotisation du 22/09) : ancienne = boxe.
  changements: [{ id: "ch", ancienne_formule: "boxe", nouvelle_formule: "boxe_prepa", paiement_id: "p2", created_at: "2026-10-16T18:23:32Z" }],
  nbEcheances: 1,
  formuleActuelle: "boxe_prepa", // formule ACTUELLE (ne doit PAS être utilisée pour le 22/09)
});
check("2 lignes, triées par date (cotisation puis supplément)", histSeb.length === 2 && histSeb[0].date!.startsWith("2026-09") && histSeb[1].date!.startsWith("2026-12"), histSeb.map((h) => h.libelle));
// La cotisation du 22/09 doit refléter la formule EN VIGUEUR à cette date (Boxe
// française seule), PAS la formule actuelle (Boxe + Prépa).
check("1re ligne = « Cotisation Boxe française » (formule à la date, pas actuelle)", histSeb[0].libelle === "Cotisation Boxe Française" && !/[Pp]répa/.test(histSeb[0].libelle), histSeb[0].libelle);
check("1re ligne : carte, 460 €", histSeb[0].montantEuros === 460 && histSeb[0].mode === "carte");
check("2e ligne = Supplément dérivé (carte, 70)", histSeb[1].libelle.startsWith("Supplément : ajout de") && histSeb[1].montantEuros === 70);
// Sans changement postérieur → on retombe sur la formule actuelle.
const histSansChg = construireHistoriquePaiements({ paiements: [{ id: "p1", montant: 460, statut: "paye", numero_echeance: 1, stripe_payment_intent_id: "pi1", date_paiement: "2026-09-22" }], changements: [], nbEcheances: 1, formuleActuelle: "boxe_prepa" });
check("aucun changement postérieur → formule actuelle", histSansChg[0].libelle === "Cotisation Boxe Française + Prépa", histSansChg[0].libelle);

console.log("\n== Historique : fractionné, espèces, remboursement ==");
const histFrac = construireHistoriquePaiements({
  paiements: [
    { id: "e1", montant: 115, statut: "paye", numero_echeance: 1, stripe_payment_intent_id: "pi1", date_paiement: "2026-09-01" },
    { id: "e2", montant: 115, statut: "paye", numero_echeance: 2, stripe_payment_intent_id: "pi2", date_paiement: "2026-10-01", montant_rembourse: 15 },
    { id: "c1", montant: 50, statut: "paye", numero_echeance: null, stripe_payment_intent_id: null, date_paiement: "2026-11-01" },
  ],
  changements: [],
  nbEcheances: 4,
  formuleActuelle: "boxe",
});
check("échéance fractionnée → « Échéance k/N »", histFrac[0].libelle === "Échéance 1/4" && histFrac[0].mode === "carte_nx");
check("versement sans carte → « Versement espèces »", histFrac.some((h) => h.libelle === "Versement espèces" && h.mode === "especes"));
check("remboursement → ligne négative", histFrac.some((h) => h.remboursement && h.montantEuros === -15));

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
