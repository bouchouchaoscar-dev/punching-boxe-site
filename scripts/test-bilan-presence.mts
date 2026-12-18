// [028] Bilan d'assiduité (fonction pure) + gardes coach (aucune donnée sensible).
// Exécuter : npx tsx scripts/test-bilan-presence.mts
import { readFileSync } from "node:fs";
import { construireBilanPresence, type SeancePresence } from "../lib/bilan-presence";

let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};
const s = (o: Partial<SeancePresence> & { date: string }): SeancePresence => ({
  date: o.date, coursId: o.coursId ?? "c1", libelle: o.libelle ?? "Boxe", discipline: o.discipline ?? "Boxe française",
  publicLabel: o.publicLabel ?? "Adultes", horaire: o.horaire ?? "18:00 – 19:30", salle: o.salle ?? "Dojo",
  profs: o.profs ?? ["Pascal"], essai: o.essai ?? false, horsFormule: o.horsFormule ?? false, ponctuelle: o.ponctuelle ?? false,
});

// Période 4 semaines (lundi 07/09 → dim 04/10/2026).
const periode = { debut: "2026-09-07", fin: "2026-10-04" };
// 5 venues : sem1 (lun 07 + mer 09), sem2 (lun 14), sem4 (jeu 01/10 ponctuelle),
// + 1 essai (sem1 mar 08) ; 1 hors formule (savate) le 09.
const seances: SeancePresence[] = [
  s({ date: "2026-09-07", discipline: "Boxe française" }),
  s({ date: "2026-09-09", discipline: "Savate", horsFormule: true }),
  s({ date: "2026-09-08", essai: true, discipline: "Boxe française" }),
  s({ date: "2026-09-14", discipline: "Boxe française" }),
  s({ date: "2026-10-01", discipline: "Préparation physique", ponctuelle: true, libelle: "Stage" }),
];
const b = construireBilanPresence(seances, periode);

console.log("\n== Chiffres clés ==");
check("total = 5 (ponctuelle et essai comptés)", b.total === 5, b.total);
check("semaines avec venue = 3 (sem1, sem2, sem4)", b.nbSemainesAvecVenue === 3, b.nbSemainesAvecVenue);
check("dernière venue = 01/10 (plus récente)", b.derniereVenue === "2026-10-01", b.derniereVenue);
check("moyenne/semaine = 5/4 = 1.3", b.moyenneParSemaine === 1.3, b.moyenneParSemaine);

console.log("\n== Ordre + flags (essai, hors formule, ponctuelle regroupés) ==");
check("liste triée par date décroissante", b.seances[0].date === "2026-10-01" && b.seances[b.seances.length - 1].date === "2026-09-07", b.seances.map((x) => x.date));
check("essai ET adhérent présents ensemble", b.seances.some((x) => x.essai) && b.seances.some((x) => !x.essai));
check("hors formule conservé", b.seances.some((x) => x.horsFormule && x.discipline === "Savate"));
check("ponctuelle comptée + marquée", b.seances.some((x) => x.ponctuelle && x.libelle === "Stage"));

console.log("\n== Répartition par discipline ==");
const disc = Object.fromEntries(b.parDiscipline.map((d) => [d.label, d.n]));
check("Boxe française = 3", disc["Boxe française"] === 3, disc);
check("Savate = 1, Prépa = 1", disc["Savate"] === 1 && disc["Préparation physique"] === 1);
check("trié par fréquence (Boxe en tête)", b.parDiscipline[0].label === "Boxe française");

console.log("\n== Séries mois / semaine (bornées à la période) ==");
check("parMois couvre sept + oct", b.parMois.length === 2 && b.parMois[0].cle === "2026-09" && b.parMois[1].cle === "2026-10", b.parMois);
check("septembre = 4 venues", b.parMois.find((m) => m.cle === "2026-09")?.n === 4);
check("parSemaine = 4 semaines (dont vides)", b.parSemaine.length === 4, b.parSemaine.map((w) => w.n));
check("semaine 07/09 = 3 venues (07+08 essai+09)", b.parSemaine[0].n === 3, b.parSemaine[0]);

console.log("\n== Moyenne : dénominateur = semaines d'OUVERTURE écoulées ==");
check("période passée inchangée : 4 semaines (fin < aujourd'hui)", b.nbSemainesReference === 4 && b.moyenneParSemaine === 1.3, { ref: b.nbSemainesReference, moy: b.moyenneParSemaine });

// Saison en cours : fin au 31/08 mais « aujourd'hui » = 28/09 → semaines futures exclues.
const saison = { debut: "2026-09-07", fin: "2027-08-31" };
const troisSept = [s({ date: "2026-09-07" }), s({ date: "2026-09-14" }), s({ date: "2026-09-21" })];
const bFutur = construireBilanPresence(troisSept, saison, { aujourdhui: "2026-09-28" });
check("semaines futures exclues : 4 semaines écoulées (pas 52)", bFutur.nbSemainesReference === 4, bFutur.nbSemainesReference);
check("moyenne réaliste (3/4 = 0.8, pas 0.1 sur la saison)", bFutur.moyenneParSemaine === 0.8, bFutur.moyenneParSemaine);
check("graphique : pas de mois futurs (septembre seul)", bFutur.parMois.length === 1 && bFutur.parMois[0].cle === "2026-09", bFutur.parMois.map((m) => m.cle));

// Vacances : semaine du 14/09 ENTIÈREMENT fermée → exclue du dénominateur.
const vacances = [{ id: "v1", libelle: "Toussaint", date_debut: "2026-09-14", date_fin: "2026-09-20" }];
const bVac = construireBilanPresence([s({ date: "2026-09-07" }), s({ date: "2026-09-21" })], saison, { aujourdhui: "2026-09-28", fermetures: vacances });
check("vacances exclues : 3 semaines d'ouverture (14/09 retirée)", bVac.nbSemainesReference === 3, bVac.nbSemainesReference);

// Arrivée en cours de saison : départ = 1ʳᵉ venue (21/09) → 2 semaines seulement.
const bArrivee = construireBilanPresence([s({ date: "2026-09-21" })], saison, { aujourdhui: "2026-09-28" });
check("arrivée en cours : départ 1ʳᵉ venue (21/09) → 2 semaines", bArrivee.nbSemainesReference === 2, bArrivee.nbSemainesReference);
// Inscrite avant sa 1ʳᵉ venue loggée → on part de l'inscription (plus ancienne des deux).
const bInscr = construireBilanPresence([s({ date: "2026-09-21" })], saison, { aujourdhui: "2026-09-28", dateInscription: "2026-09-14" });
check("inscription plus ancienne que 1ʳᵉ venue → départ inscription (3 sem.)", bInscr.nbSemainesReference === 3, bInscr.nbSemainesReference);

console.log("\n== Période vide ==");
const vide = construireBilanPresence([], periode);
check("aucune venue → total 0, dernière null", vide.total === 0 && vide.derniereVenue === null && vide.moyenneParSemaine === 0);

console.log("\n== Gardes COACH : aucune donnée sensible ==");
const srv = readFileSync("lib/bilan-presence-server.ts", "utf8");
check("en-tête : statut (paiement) SEULEMENT hors coach", /if \(!pourCoach\)[\s\S]{0,120}statutTrombi/.test(srv));
check("candidats coach : photo en data-URI (pas d'URL signée)", srv.includes("pourCoach") && srv.includes("photoDataUri"));
check("candidat : aucun email/téléphone/date de naissance exposé", !/email|telephone|date_naissance/.test(srv.slice(srv.indexOf("export type Candidat"), srv.indexOf("export type Candidat") + 300)));
const coachBilan = readFileSync("app/api/coach/presence/bilan/route.ts", "utf8");
check("route coach bilan : enteteBilan(..., true) [pourCoach]", /enteteBilan\([^)]*,\s*true\)/.test(coachBilan));
check("route coach bilan : hasRole coach/admin (fail-closed)", coachBilan.includes('hasRole(request, ["coach", "admin"])'));
const coachRech = readFileSync("app/api/coach/presence/recherche-historique/route.ts", "utf8");
check("route coach recherche : chercherCandidats(..., true)", coachRech.includes("saison, true)"));
const adminBilan = readFileSync("app/api/admin/presence/bilan/route.ts", "utf8");
check("route admin bilan : isAdminRequest + exigerData via helpers", adminBilan.includes("isAdminRequest(request)") && adminBilan.includes("chargerPresencesPersonne"));
check("route admin bilan : fermetures + inscription + aujourd'hui passés", adminBilan.includes("chargerFermetures") && adminBilan.includes("dateInscription: tete.dateInscription") && adminBilan.includes("aujourdhui"));
check("route coach bilan : même règle de moyenne (fermetures + aujourd'hui)", coachBilan.includes("chargerFermetures") && coachBilan.includes("aujourdhui"));
check("en-tête : date d'inscription (created_at) exposée pour le départ du calcul", srv.includes("dateInscription") && srv.includes("created_at"));
check("bilan : essai + inscription regroupés (converti_dossier_id)", srv.includes("converti_dossier_id"));
const modal = readFileSync("components/admin/BilanPresenceModal.tsx", "utf8");
check("modale : statut affiché seulement si présent (entete.statut)", modal.includes("data.entete.statut &&"));
check("modale : « Voir la fiche » admin uniquement", modal.includes("!coach && onVoirFiche"));

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
