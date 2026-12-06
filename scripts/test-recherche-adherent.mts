// [026] Recherche adhérent multi-champs (nom, adresse, email adhérent/parent/foyer).
// Source unique lib/recherche-adherent. Vérifie tolérance (accents/casse, partiel,
// multi-mots), indices d'affichage, et l'ISOLEMENT coach (nom/prénom seuls).
// Exécuter : npx tsx scripts/test-recherche-adherent.mts
import { readFileSync } from "node:fs";
import {
  normaliserRecherche,
  correspondRecherche,
  construireChampsParAdherent,
  champsNomPrenom,
  adresseAffichage,
  type AdherentRecherche,
} from "../lib/recherche-adherent";

let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};

const ADULTE = "1980-05-10"; // majeur
const MINEUR = "2015-03-01"; // mineur (ref 2026)

// Foyer : parent Sophie Martin (adulte, email parent@gmail.com) + enfant Luc Martin
// (mineur, sans email propre). Même compte (acc1) et foyer (foy1). Adresse commune.
const adherents: AdherentRecherche[] = [
  { id: "p1", prenom: "Sophie", nom: "Martin", email: "parent@gmail.com", date_naissance: ADULTE, titulaire_id: "acc1", foyer_id: "foy1", adresse: "12 rue des Lilas", code_postal: "94130", ville: "Nogent" },
  { id: "c1", prenom: "Luc", nom: "Martin", email: "", date_naissance: MINEUR, titulaire_id: "acc1", foyer_id: "foy1", adresse: "12 rue des Lilas", code_postal: "94130", ville: "Nogent" },
  // Adhérent isolé pour l'accent : rue de l'Église à Créteil.
  { id: "x1", prenom: "Aïcha", nom: "Benali", email: "aicha@outlook.fr", date_naissance: ADULTE, titulaire_id: "acc2", foyer_id: null, adresse: "3 rue de l'Église", code_postal: "94000", ville: "Créteil" },
];
const champs = construireChampsParAdherent(adherents);
const cherche = (id: string, q: string) => correspondRecherche(q, champs.get(id) ?? []);

console.log("\n== Normalisation (accents, casse, espaces) ==");
check("accents retirés + minuscule", normaliserRecherche("RUE de l'Église") === "rue de l'eglise");
check("espaces multiples réduits", normaliserRecherche("  martin   nogent ") === "martin nogent");

console.log("\n== Nom / prénom ==");
check("nom", cherche("p1", "martin").ok);
check("prénom (casse)", cherche("p1", "SOPHIE").ok);
check("nom : indice nul (pas affiché)", cherche("p1", "martin").indice === null);

console.log("\n== Adresse : rue partielle, code postal, ville ==");
check("rue partielle « rue des lilas »", cherche("p1", "rue des lilas").ok);
check("code postal « 94130 »", cherche("p1", "94130").ok);
check("ville « nogent »", cherche("p1", "nogent").ok);
check("indice adresse affiché", cherche("p1", "94130").indice?.categorie === "adresse");
check("indice = adresse formatée", cherche("p1", "94130").indice?.texte === "12 rue des Lilas, 94130 Nogent", cherche("p1", "94130").indice);
check("accent : « eglise » trouve « Église »", cherche("x1", "eglise").ok);

console.log("\n== Email adhérent / parent / foyer ==");
check("email adhérent (partiel « gmail »)", cherche("p1", "gmail").ok);
check("email adhérent : indice sans label", cherche("p1", "parent@gmail.com").indice?.label === undefined);
check("MINEUR trouvé par l'email du parent", cherche("c1", "parent@gmail.com").ok);
check("indice « email du parent » pour le mineur", cherche("c1", "parent@gmail.com").indice?.label === "email du parent", cherche("c1", "parent@gmail.com").indice);

// Un adulte dont un autre membre du foyer a un email → « email du foyer ».
const foyerAdultes: AdherentRecherche[] = [
  { id: "a1", prenom: "Marc", nom: "Petit", email: "marc@free.fr", date_naissance: ADULTE, titulaire_id: "acc3", foyer_id: "foy3" },
  { id: "a2", prenom: "Julie", nom: "Petit", email: "julie@free.fr", date_naissance: ADULTE, titulaire_id: "acc3", foyer_id: "foy3" },
];
const champsF = construireChampsParAdherent(foyerAdultes);
const rFoyer = correspondRecherche("julie@free.fr", champsF.get("a1") ?? []);
check("adulte trouvé par l'email d'un autre membre", rFoyer.ok);
check("indice « email du foyer » (adulte)", rFoyer.indice?.label === "email du foyer", rFoyer.indice);

console.log("\n== Multi-mots combinés ==");
check("« martin nogent » trouve le Martin de Nogent", cherche("p1", "martin nogent").ok);
check("« martin créteil » ne matche PAS le Martin de Nogent", !cherche("p1", "martin créteil").ok);
check("un mot sans correspondance → rejet", !cherche("p1", "martin toulouse").ok);

console.log("\n== Requête vide → tout passe, sans indice ==");
check("vide → ok", cherche("p1", "").ok && cherche("p1", "   ").indice === null);

console.log("\n== ISOLEMENT COACH : nom/prénom seuls, jamais adresse/email ==");
const champsCoach = champsNomPrenom("Sophie", "Martin");
check("coach : nom trouvé", correspondRecherche("martin", champsCoach).ok);
check("coach : adresse NON trouvée", !correspondRecherche("rue des lilas", champsCoach).ok);
check("coach : code postal NON trouvé", !correspondRecherche("94130", champsCoach).ok);
check("coach : email NON trouvé", !correspondRecherche("parent@gmail.com", champsCoach).ok);
check("coach : aucun champ adresse/email dans les champs", champsCoach.every((c) => c.categorie === "nom"));

console.log("\n== adresseAffichage ==");
check("adresse vide → null", adresseAffichage({ adresse: null, code_postal: null, ville: null }) === null);
check("ville seule", adresseAffichage({ adresse: null, code_postal: null, ville: "Nogent" }) === "Nogent");

console.log("\n== Gardes composants + endpoint coach ==");
const srcRech = readFileSync("lib/recherche-adherent.ts", "utf8");
check("module : commentaire d'isolement coach", /réservée à l'ADMIN/.test(srcRech));
const adh = readFileSync("components/admin/AdherentsTable.tsx", "utf8");
check("Adhérents : placeholder « Nom, prénom, adresse ou email »", adh.includes("Nom, prénom, adresse ou email"));
check("Adhérents : filtre via correspondRecherche", adh.includes("correspondRecherche"));
check("Adhérents : filtres statut/formule conservés", adh.includes("matchStatutFiltre") && adh.includes("formuleCle"));
const tro = readFileSync("components/admin/Trombinoscope.tsx", "utf8");
check("Trombi : champs étendus construits SEULEMENT hors coach", tro.includes("isCoach ? null : construireChampsParAdherent"));
check("Trombi : coach → champsNomPrenom", tro.includes("isCoach ? champsNomPrenom"));
check("Trombi : placeholder coach limité au nom", tro.includes('isCoach ? "Rechercher un nom…"'));
const coachRoute = readFileSync("lib/trombi-server.ts", "utf8");
const bloc = coachRoute.slice(coachRoute.indexOf("export function toMembrePublic"), coachRoute.indexOf("export function toMembrePublic") + 500);
check("payload coach : aucun email", !/email/i.test(bloc));
check("payload coach : aucune adresse/ville/CP", !/adresse|\bville\b|code_postal/i.test(bloc));

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
