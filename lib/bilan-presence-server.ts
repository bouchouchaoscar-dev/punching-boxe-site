// [028] Logique SERVEUR du bilan d'assiduité : recherche (dossiers + essais sans
// dossier), chargement groupé des présences d'une personne, résolution des séances
// (cours + profs + hors-formule), en-tête. Partagé admin/coach via `pourCoach`
// (coach : aucune donnée de paiement/email/téléphone/date de naissance).
import type { SupabaseClient } from "@supabase/supabase-js";
import { exigerData } from "./supabase";
import { statutTrombi } from "./paiement";
import { signerUrls } from "./storage-url";
import { photoDataUri } from "./trombi-server";
import { normaliserRecherche } from "./recherche-adherent";
import { estMineur, formuleLabel, type PackageType } from "./pricing";
import {
  toISODate, lundiDeLaSemaine, plageHoraire, disciplineLabel, publicLabel,
  adherentDansDiscipline, type PeriodeFermeture,
} from "./planning";
import type { SeancePresence } from "./bilan-presence";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const cleSemaine = (dateISO: string) => toISODate(lundiDeLaSemaine(new Date(`${dateISO}T00:00:00`)));

export type Candidat = { kind: "dossier" | "essai"; id: string; prenom: string; nom: string; type: "jeune" | "adulte" | null; photo: string | null; essai: boolean };

// Recherche nom/prénom (≥ 2 lettres, accents/casse ignorés, 8 max). Dossiers de la
// saison + essais SANS dossier (badge « Essai »). `pourCoach` : photos en data-URI.
export async function chercherCandidats(
  supabase: SupabaseClient, q: string, saison: string, pourCoach: boolean,
): Promise<Candidat[]> {
  const t = normaliserRecherche(q);
  if (t.length < 2) return [];
  const cle = (p: string, n: string) => normaliserRecherche(`${p} ${n}`).includes(t);

  const adh = exigerData(
    await supabase.from("adherents").select("id, prenom, nom, photo_url, type_adherent").eq("saison", saison),
    "bilan: recherche dossiers",
  );
  const ess = exigerData(
    await supabase.from("essais").select("id, prenom, nom, date_naissance, converti_dossier_id").is("converti_dossier_id", null),
    "bilan: recherche essais",
  );

  const dossiers = (adh ?? [])
    .filter((a) => cle(String(a.prenom ?? ""), String(a.nom ?? "")))
    .map((a) => ({ kind: "dossier" as const, id: a.id as string, prenom: String(a.prenom ?? ""), nom: String(a.nom ?? ""), type: (a.type_adherent as "jeune" | "adulte" | null) ?? null, photo_url: (a.photo_url as string | null) ?? null, essai: false }));
  const essais = (ess ?? [])
    .filter((e) => cle(String(e.prenom ?? ""), String(e.nom ?? "")))
    .map((e) => ({ kind: "essai" as const, id: e.id as string, prenom: String(e.prenom ?? ""), nom: String(e.nom ?? ""), type: (estMineur(e.date_naissance as string | null) ? "jeune" : "adulte") as "jeune" | "adulte", photo_url: null as string | null, essai: true }));

  const liste = [...dossiers, ...essais]
    .sort((a, b) => a.nom.localeCompare(b.nom, "fr", { sensitivity: "base" }) || a.prenom.localeCompare(b.prenom, "fr", { sensitivity: "base" }))
    .slice(0, 8);

  // Photos : signées (admin) ou data-URI (coach).
  const photos = pourCoach
    ? await Promise.all(liste.map((c) => (c.photo_url ? photoDataUri(c.photo_url) : Promise.resolve(null))))
    : await signerUrls(liste.map((c) => c.photo_url));
  return liste.map((c, i) => ({ kind: c.kind, id: c.id, prenom: c.prenom, nom: c.nom, type: c.type, essai: c.essai, photo: photos[i] ?? null }));
}

// Périodes de fermeture (vacances) : semaines entièrement fermées exclues du calcul
// de la moyenne. exigerData (une erreur ne doit pas élargir à tort le dénominateur).
export async function chargerFermetures(supabase: SupabaseClient): Promise<PeriodeFermeture[]> {
  return (exigerData(
    await supabase.from("periodes_fermeture").select("id, libelle, date_debut, date_fin"),
    "bilan: périodes de fermeture",
  ) ?? []) as PeriodeFermeture[];
}

type Cible = { dossierId?: string; essaiId?: string; from: string; to: string };

// Présences d'une personne sur la période, EN UNE requête groupée. Pour un dossier :
// ses présences d'adhérent ET les présences d'essai converties vers ce dossier
// (converti_dossier_id) → essai puis inscription regroupés. exigerData partout.
export async function chargerPresencesPersonne(supabase: SupabaseClient, c: Cible): Promise<{ cours_id: string; date_seance: string; essai_id: string | null; dossier_id: string | null }[]> {
  if (!ISO.test(c.from) || !ISO.test(c.to)) return [];
  if (c.essaiId) {
    return (exigerData(
      await supabase.from("presences").select("cours_id, date_seance, essai_id, dossier_id").eq("essai_id", c.essaiId).gte("date_seance", c.from).lte("date_seance", c.to),
      "bilan: présences essai",
    ) ?? []) as never;
  }
  if (!c.dossierId) return [];
  // Essais convertis vers ce dossier (leurs présences lui appartiennent).
  const essais = exigerData(
    await supabase.from("essais").select("id").eq("converti_dossier_id", c.dossierId),
    "bilan: essais convertis",
  );
  const essaiIds = (essais ?? []).map((e) => e.id as string);
  const base = supabase.from("presences").select("cours_id, date_seance, essai_id, dossier_id").gte("date_seance", c.from).lte("date_seance", c.to);
  const filtreOr = essaiIds.length
    ? base.or(`dossier_id.eq.${c.dossierId},essai_id.in.(${essaiIds.join(",")})`)
    : base.eq("dossier_id", c.dossierId);
  return (exigerData(await filtreOr, "bilan: présences dossier") ?? []) as never;
}

// Résout chaque présence en séance affichable (cours + horaire + prof(s) + badges).
// `formuleDossier` : (package, option) pour le hors-formule (null pour un essai pur).
export async function construireSeances(
  supabase: SupabaseClient,
  presences: { cours_id: string; date_seance: string; essai_id: string | null; dossier_id: string | null }[],
  formuleDossier: { package: string | null; option: boolean } | null,
): Promise<SeancePresence[]> {
  if (!presences.length) return [];
  const coursIds = [...new Set(presences.map((p) => p.cours_id))];
  const semaines = [...new Set(presences.map((p) => cleSemaine(p.date_seance)))];

  const coursRows = exigerData(
    await supabase.from("cours").select("id, libelle, discipline, type_adherent, heure_debut, heure_fin, salle, date_unique").in("id", coursIds),
    "bilan: cours",
  );
  const coursById = new Map((coursRows ?? []).map((c) => [c.id as string, c]));

  const affs = exigerData(
    await supabase.from("affectations").select("cours_id, semaine, prof_id, statut").in("cours_id", coursIds).in("semaine", semaines),
    "bilan: affectations",
  );
  const profsRows = exigerData(await supabase.from("profs").select("id, nom, prenom"), "bilan: profs");
  const profNom = new Map((profsRows ?? []).map((p) => [p.id as string, `${(p.prenom as string) ?? ""} ${(p.nom as string) ?? ""}`.trim() || "Prof"]));
  const profsParSeance = new Map<string, string[]>();
  for (const a of affs ?? []) {
    if ((a.statut as string) === "annule" || !a.prof_id) continue;
    const k = `${a.cours_id}|${a.semaine}`;
    (profsParSeance.get(k) ?? profsParSeance.set(k, []).get(k)!).push(profNom.get(a.prof_id as string) ?? "Prof");
  }

  return presences.map((p) => {
    const c = coursById.get(p.cours_id);
    const discipline = (c?.discipline as string | null) ?? null;
    const essai = !!p.essai_id;
    const horsFormule = !essai && !!formuleDossier && !!discipline
      ? !adherentDansDiscipline(formuleDossier.package, formuleDossier.option, discipline)
      : false;
    return {
      date: p.date_seance,
      coursId: p.cours_id,
      libelle: (c?.libelle as string) ?? "Cours",
      discipline: disciplineLabel(discipline),
      publicLabel: publicLabel((c?.type_adherent as string | null) ?? null),
      horaire: plageHoraire((c?.heure_debut as string) ?? null, (c?.heure_fin as string) ?? null),
      salle: (c?.salle as string | null) ?? null,
      profs: profsParSeance.get(`${p.cours_id}|${cleSemaine(p.date_seance)}`) ?? [],
      essai,
      horsFormule,
      ponctuelle: !!c?.date_unique,
    } as SeancePresence;
  });
}

export type EnteteBilan = { prenom: string; nom: string; formule: string; photo: string | null; type: string | null; essai: boolean; statut?: { couleur: "vert" | "orange" | "rouge"; label: string } | null };

const CHAMPS_DOSSIER = "id, prenom, nom, photo_url, package, option_prepa_physique, type_adherent, statut_paiement, mode_paiement, nb_echeances, echeances_payees, engage_at, annule_at, paiement_a_verifier, supplement_statut, created_at";

// En-tête du bilan. ADMIN : pastille statutTrombi + photo signée. COACH : aucun
// statut de paiement, photo en data-URI ; jamais d'email/téléphone/date de naissance.
export async function enteteBilan(
  supabase: SupabaseClient, cible: { dossierId?: string; essaiId?: string }, pourCoach: boolean,
): Promise<{ ok: true; entete: EnteteBilan; formuleDossier: { package: string | null; option: boolean } | null; dateInscription: string | null } | { ok: false }> {
  if (cible.essaiId) {
    const e = exigerData(await supabase.from("essais").select("prenom, nom").eq("id", cible.essaiId).maybeSingle(), "bilan: essai entête");
    if (!e) return { ok: false };
    return { ok: true, entete: { prenom: String(e.prenom ?? ""), nom: String(e.nom ?? ""), formule: "Séance d'essai", photo: null, type: null, essai: true, statut: pourCoach ? undefined : null }, formuleDossier: null, dateInscription: null };
  }
  if (!cible.dossierId) return { ok: false };
  const a = exigerData(await supabase.from("adherents").select(CHAMPS_DOSSIER).eq("id", cible.dossierId).maybeSingle(), "bilan: dossier entête");
  if (!a) return { ok: false };
  const photo = pourCoach ? await photoDataUri((a.photo_url as string | null) ?? null) : (await signerUrls([(a.photo_url as string | null) ?? null]))[0];
  const entete: EnteteBilan = {
    prenom: String(a.prenom ?? ""), nom: String(a.nom ?? ""),
    formule: formuleLabel((a.package as PackageType) ?? null, !!a.option_prepa_physique),
    photo: photo ?? null, type: (a.type_adherent as string | null) ?? null, essai: false,
  };
  if (!pourCoach) {
    const st = statutTrombi(a as Parameters<typeof statutTrombi>[0]);
    entete.statut = { couleur: st.couleur, label: st.label };
  }
  const dateInscription = ((a.created_at as string | null) ?? "").slice(0, 10) || null;
  return { ok: true, entete, formuleDossier: { package: (a.package as string | null) ?? null, option: !!a.option_prepa_physique }, dateInscription };
}
