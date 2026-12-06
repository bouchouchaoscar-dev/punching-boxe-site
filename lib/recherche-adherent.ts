// ============================================================================
// RECHERCHE ADHÉRENT — normalisation + correspondance, SOURCE UNIQUE partagée par
// les onglets Adhérents et Trombinoscope (admin) et la vue coach (nom/prénom seuls).
// Pur, testable, zéro I/O. La recherche par adresse / email est réservée à l'ADMIN :
// les champs étendus ne sont construits QUE côté admin (données déjà chargées) ;
// la vue coach ne reçoit ni adresse ni email et ne peut donc matcher que le nom.
// ============================================================================
import { estMineur } from "./pricing";

/** Minuscules, sans accents, espaces multiples réduits, trim. SOURCE UNIQUE. */
export function normaliserRecherche(s: string | null | undefined): string {
  return (s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export type CategorieChamp = "nom" | "adresse" | "email";
export type ChampRecherche = { categorie: CategorieChamp; label?: string; texte: string };
export type IndiceRecherche = { categorie: "adresse" | "email"; label?: string; texte: string };

/**
 * Un adhérent correspond-il à la requête ? Tolérant (normalisé), MULTI-MOTS :
 * chaque mot doit matcher AU MOINS un champ (ET entre mots, OU entre champs) →
 * « martin nogent » trouve un Martin qui habite Nogent. Renvoie aussi un `indice`
 * : le 1er champ NON-nom qui a matché (pour expliquer discrètement pourquoi la
 * ligne remonte). Requête vide → tout passe, sans indice.
 */
export function correspondRecherche(q: string, champs: ChampRecherche[]): { ok: boolean; indice: IndiceRecherche | null } {
  const termes = normaliserRecherche(q).split(" ").filter(Boolean);
  if (termes.length === 0) return { ok: true, indice: null };
  const prepares = champs
    .filter((c) => c.texte && c.texte.trim())
    .map((c) => ({ c, n: normaliserRecherche(c.texte) }));
  let indice: IndiceRecherche | null = null;
  for (const t of termes) {
    const hit = prepares.find((p) => p.n.includes(t));
    if (!hit) return { ok: false, indice: null };
    if (!indice && hit.c.categorie !== "nom") {
      indice = { categorie: hit.c.categorie, label: hit.c.label, texte: hit.c.texte };
    }
  }
  return { ok: true, indice };
}

/** Adresse lisible « 12 rue des Lilas, 94130 Nogent » (null si rien). */
export function adresseAffichage(a: { adresse?: string | null; code_postal?: string | null; ville?: string | null }): string | null {
  const rue = (a.adresse ?? "").trim();
  const cpVille = [a.code_postal, a.ville].map((x) => (x ?? "").trim()).filter(Boolean).join(" ");
  if (!rue && !cpVille) return null;
  return [rue, cpVille].filter(Boolean).join(", ");
}

// Adhérent minimal nécessaire à la construction des champs (admin).
export type AdherentRecherche = {
  id: string;
  nom: string | null;
  prenom: string | null;
  email: string | null;
  adresse?: string | null;
  code_postal?: string | null;
  ville?: string | null;
  date_naissance?: string | null;
  titulaire_id?: string | null;
  foyer_id?: string | null;
};

function ajouter(map: Map<string, Set<string>>, cle: string, email: string) {
  (map.get(cle) ?? map.set(cle, new Set()).get(cle)!).add(email);
}

/**
 * Construit, pour CHAQUE adhérent, ses champs de recherche ADMIN : nom+prénom,
 * adresse, email propre, et les emails de contact des AUTRES membres du même
 * compte (titulaire_id) ou foyer (foyer_id) — étiquetés « email du parent » si
 * l'adhérent est mineur, sinon « email du foyer ». Aucune requête : tout vient de
 * la liste admin déjà chargée (adherents.email porte l'email de contact).
 */
export function construireChampsParAdherent(adherents: AdherentRecherche[]): Map<string, ChampRecherche[]> {
  const emailsParCompte = new Map<string, Set<string>>();
  const emailsParFoyer = new Map<string, Set<string>>();
  for (const a of adherents) {
    const e = (a.email ?? "").trim();
    if (!e) continue;
    if (a.titulaire_id) ajouter(emailsParCompte, a.titulaire_id, e);
    if (a.foyer_id) ajouter(emailsParFoyer, a.foyer_id, e);
  }

  const out = new Map<string, ChampRecherche[]>();
  for (const a of adherents) {
    const champs: ChampRecherche[] = [{ categorie: "nom", texte: `${a.prenom ?? ""} ${a.nom ?? ""}` }];
    const adr = adresseAffichage(a);
    if (adr) champs.push({ categorie: "adresse", texte: adr });

    const own = (a.email ?? "").trim();
    const ownNorm = normaliserRecherche(own);
    if (own) champs.push({ categorie: "email", texte: own });

    const labelFamille = estMineur(a.date_naissance ?? null) ? "email du parent" : "email du foyer";
    const familiaux = new Set<string>();
    for (const [cle, map] of [[a.titulaire_id, emailsParCompte], [a.foyer_id, emailsParFoyer]] as const) {
      if (!cle) continue;
      for (const e of map.get(cle) ?? []) {
        if (normaliserRecherche(e) === ownNorm) continue; // déjà couvert par l'email propre
        familiaux.add(e);
      }
    }
    for (const e of familiaux) champs.push({ categorie: "email", label: labelFamille, texte: e });

    out.set(a.id, champs);
  }
  return out;
}

/** Champs de recherche COACH : nom + prénom UNIQUEMENT (jamais adresse/email). */
export function champsNomPrenom(prenom: string | null, nom: string | null): ChampRecherche[] {
  return [{ categorie: "nom", texte: `${prenom ?? ""} ${nom ?? ""}` }];
}

/** Doit-on afficher l'indice sous le nom ? (adresse, ou email de parent/foyer ;
 * pas l'email propre, déjà visible ailleurs). */
export function indiceAffichable(indice: IndiceRecherche | null): boolean {
  return !!indice && (indice.categorie === "adresse" || !!indice.label);
}

/** Texte de l'indice : « 12 rue des Lilas, 94130 Nogent » ou « email du parent : x@y ». */
export function texteIndice(indice: IndiceRecherche): string {
  return indice.label ? `${indice.label} : ${indice.texte}` : indice.texte;
}
