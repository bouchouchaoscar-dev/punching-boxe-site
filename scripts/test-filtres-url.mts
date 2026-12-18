// [027] Persistance des filtres dans l'URL : parsing/validation (valeur invalide
// ignorée), sérialisation (seulement ≠ défaut), + gardes composants/dashboard.
// Exécuter : npx tsx scripts/test-filtres-url.mts
import { readFileSync } from "node:fs";
import { parseFiltres, serialiserFiltres, estValide, type ParamDef } from "../lib/filtres-url";

let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};

const defs: Record<string, ParamDef> = {
  q: { def: "" },
  statut: { def: "all", valide: ["all", "echec", "a_finaliser", "attente_especes"] },
  type: { def: "all", valide: ["all", "adulte", "jeune"] },
};

console.log("\n== Parsing + validation (valeur inconnue/invalide ignorée) ==");
check("lecture d'un filtre valide", parseFiltres("statut=echec", defs).statut === "echec");
check("recherche texte libre", parseFiltres("q=martin%20nogent", defs).q === "martin nogent");
check("valeur INVALIDE → repli défaut (sans erreur)", parseFiltres("statut=nimporte", defs).statut === "all", parseFiltres("statut=nimporte", defs));
check("param absent → défaut", parseFiltres("", defs).type === "all");
check("param INCONNU ignoré (pas d'erreur)", JSON.stringify(parseFiltres("zzz=1&statut=echec", defs)) === JSON.stringify({ q: "", statut: "echec", type: "all" }));
check("combinaison de filtres", (() => { const v = parseFiltres("statut=a_finaliser&type=jeune&q=lou", defs); return v.statut === "a_finaliser" && v.type === "jeune" && v.q === "lou"; })());

console.log("\n== Sérialisation (seulement les valeurs ≠ défaut) ==");
check("défauts → query VIDE (URL propre)", serialiserFiltres({ q: "", statut: "all", type: "all" }, defs) === "");
check("un seul filtre actif", serialiserFiltres({ q: "", statut: "echec", type: "all" }, defs) === "statut=echec");
check("recherche encodée", serialiserFiltres({ q: "a b", statut: "all", type: "all" }, defs) === "q=a+b");
check("aller-retour parse∘serialise stable", (() => { const v = { q: "x", statut: "echec", type: "adulte" }; return JSON.stringify(parseFiltres(serialiserFiltres(v, defs), defs)) === JSON.stringify(v); })());
check("préserve un param étranger existant", serialiserFiltres({ q: "", statut: "echec", type: "all" }, defs, "saison=2026-2027").includes("saison=2026-2027"));
check("retrait d'un filtre nettoie l'URL", serialiserFiltres({ q: "", statut: "all", type: "all" }, defs, "statut=echec") === "");

console.log("\n== estValide ==");
check("liste blanche", estValide(defs.statut, "echec") === true && estValide(defs.statut, "x") === false);
check("texte libre toujours valide", estValide(defs.q, "n'importe quoi") === true);

console.log("\n== Gardes composants + dashboard ==");
const adh = readFileSync("components/admin/AdherentsTable.tsx", "utf8");
check("Adhérents : filtres via useFiltresUrl", adh.includes("useFiltresUrl("));
check("Adhérents : puces FiltresChips + reset", adh.includes("<FiltresChips") && adh.includes("onToutEffacer={reset}"));
check("Adhérents : restauration du scroll", adh.includes("useScrollRestore("));
check("Adhérents : mémorise l'URL de retour", adh.includes('sessionStorage.setItem("retour:liste"'));
const tro = readFileSync("components/admin/Trombinoscope.tsx", "utf8");
check("Trombi : useFiltresUrl + puces + scroll", tro.includes("useFiltresUrl(") && tro.includes("<FiltresChips") && tro.includes("useScrollRestore("));
const fiche = readFileSync("components/admin/FicheAdherent.tsx", "utf8");
check("Fiche : retour vers la liste FILTRÉE mémorisée", fiche.includes('sessionStorage.getItem("retour:liste")') && fiche.includes("href={retourHref}"));
const dash = readFileSync("components/admin/Dashboard.tsx", "utf8");
check("Dashboard : KPI → liste filtrée (statut dans l'URL)", dash.includes("/admin/adherents?statut=a_finaliser") && dash.includes("statut=attente_especes") && dash.includes("statut=echec"));
const chips = readFileSync("components/admin/FiltresChips.tsx", "utf8");
check("Chips : « Tout effacer » + croix par filtre", chips.includes("Tout effacer") && chips.includes("onRetirer"));
const hook = readFileSync("lib/filtres-url.ts", "utf8");
check("URL mise à jour SANS entrée d'historique (replaceState)", hook.includes("history.replaceState"));

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
