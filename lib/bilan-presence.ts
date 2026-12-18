// ============================================================================
// [028] BILAN D'ASSIDUITÉ — fonction PURE (aucune I/O), SOURCE UNIQUE réutilisée
// par la recherche de l'Historique (Présence) ET la fiche adhérent. À partir des
// séances déjà résolues (cours, prof, hors-formule), calcule total, semaines avec
// venue, dernière venue, moyenne/semaine, répartition par discipline, séries par
// mois / par semaine, et la liste chronologique (plus récente d'abord).
// ============================================================================
import { toISODate, lundiDeLaSemaine } from "./planning";

export type SeancePresence = {
  date: string; // ISO (date de la séance)
  coursId: string;
  libelle: string;
  discipline: string; // libellé
  publicLabel: string; // Adultes / Jeunes / Tous
  horaire: string; // "18:00 – 19:30"
  salle: string | null;
  profs: string[]; // noms des profs affectés à la séance
  essai: boolean; // présence d'essai
  horsFormule: boolean; // la séance ne correspond pas à la formule du dossier
  ponctuelle: boolean; // séance ponctuelle (date_unique)
};

export type BilanPresence = {
  total: number;
  nbSemainesAvecVenue: number;
  derniereVenue: string | null;
  moyenneParSemaine: number; // sur la période (1 décimale)
  parDiscipline: { label: string; n: number }[];
  parMois: { cle: string; label: string; n: number }[];
  parSemaine: { cle: string; label: string; n: number }[];
  seances: SeancePresence[]; // triées date décroissante
};

const r1 = (n: number) => Math.round(n * 10) / 10;

function moisEntre(debutISO: string, finISO: string): string[] {
  const [dy, dm] = debutISO.split("-").map(Number);
  const [fy, fm] = finISO.split("-").map(Number);
  const out: string[] = [];
  let y = dy, m = dm;
  while (y < fy || (y === fy && m <= fm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m++; if (m > 12) { m = 1; y++; }
    if (out.length > 60) break; // garde-fou
  }
  return out;
}

function lundisEntre(debutISO: string, finISO: string): string[] {
  const d0 = lundiDeLaSemaine(new Date(`${debutISO}T00:00:00`));
  const f0 = lundiDeLaSemaine(new Date(`${finISO}T00:00:00`));
  const out: string[] = [];
  for (const t = new Date(d0); t <= f0; t.setDate(t.getDate() + 7)) {
    out.push(toISODate(t));
    if (out.length > 120) break;
  }
  return out;
}

const labelMois = (cle: string) => {
  const [y, m] = cle.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "short", year: "2-digit" });
};
const labelSemaine = (lundiISO: string) => {
  const [y, m, d] = lundiISO.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" });
};

export function construireBilanPresence(
  seances: SeancePresence[],
  periode: { debut: string; fin: string },
): BilanPresence {
  const tri = [...seances].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // décroissant
  const total = tri.length;

  const semaines = new Set(tri.map((s) => toISODate(lundiDeLaSemaine(new Date(`${s.date}T00:00:00`)))));
  const nbSemainesAvecVenue = semaines.size;
  const derniereVenue = tri[0]?.date ?? null;

  const nbSemainesPeriode = Math.max(1, lundisEntre(periode.debut, periode.fin).length);
  const moyenneParSemaine = r1(total / nbSemainesPeriode);

  // Répartition par discipline (libellé), triée par fréquence décroissante.
  const disc = new Map<string, number>();
  for (const s of tri) disc.set(s.discipline, (disc.get(s.discipline) ?? 0) + 1);
  const parDiscipline = [...disc.entries()].map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));

  // Séries par mois (toujours) et par semaine (périodes courtes), bornes de la période.
  const parMoisMap = new Map<string, number>();
  for (const s of tri) { const cle = s.date.slice(0, 7); parMoisMap.set(cle, (parMoisMap.get(cle) ?? 0) + 1); }
  const parMois = moisEntre(periode.debut, periode.fin).map((cle) => ({ cle, label: labelMois(cle), n: parMoisMap.get(cle) ?? 0 }));

  const parSemMap = new Map<string, number>();
  for (const s of tri) { const cle = toISODate(lundiDeLaSemaine(new Date(`${s.date}T00:00:00`))); parSemMap.set(cle, (parSemMap.get(cle) ?? 0) + 1); }
  const parSemaine = lundisEntre(periode.debut, periode.fin).map((cle) => ({ cle, label: labelSemaine(cle), n: parSemMap.get(cle) ?? 0 }));

  return { total, nbSemainesAvecVenue, derniereVenue, moyenneParSemaine, parDiscipline, parMois, parSemaine, seances: tri };
}
