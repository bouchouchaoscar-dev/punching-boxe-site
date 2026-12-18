"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { FileText } from "lucide-react";
import { useSaisonAdmin } from "./SaisonContext";
import { PageHeader } from "./PageHeader";
import { FiltresBar } from "./FiltresBar";
import { FiltresChips, type Chip } from "./FiltresChips";
import { useFiltresUrl, useScrollRestore } from "@/lib/filtres-url";
import { IconButton } from "@/components/ui/IconButton";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { adminAuthHeaders, getAdminRole } from "@/lib/admin-auth";
import {
  statutTrombi,
  matchStatutFiltre,
  estVisibleTrombi,
  STATUT_FILTRE_OPTIONS,
  type StatutFiltre,
  type TrombiStatutCode,
} from "@/lib/paiement";
import {
  formuleLabel,
  formuleCle,
  FORMULE_FILTRE_OPTIONS,
  type FormuleCle,
  type PackageType,
} from "@/lib/pricing";
import { formaterPrenom, formaterNom } from "@/lib/noms";
import {
  construireChampsParAdherent,
  correspondRecherche,
  champsNomPrenom,
  indiceAffichable,
  texteIndice,
  type IndiceRecherche,
} from "@/lib/recherche-adherent";
import type { Adherent } from "@/lib/types";

type Couleur = "vert" | "orange" | "rouge";

// Modèle d'affichage UNIFIÉ (admin + coach). En admin, `href` mène à la fiche
// et les données viennent du contexte ; en coach, `href` est null (non
// cliquable) et les données viennent de /api/coach/trombinoscope (minimal).
type TrombiItem = {
  key: string;
  href: string | null;
  prenom: string;
  nom: string;
  formule: string;
  pkg: string; // code package (affichage)
  formuleCode: FormuleCle | null; // 3 formules harmonisées (filtre)
  type: string; // jeune | adulte (filtre)
  statutCode: string; // filtre
  statutCouleur: Couleur;
  statutLabel: string;
  photo: string | null; // admin: URL ; coach: data-URI
  initiales: string;
  indice?: IndiceRecherche | null; // pourquoi la ligne remonte (adresse/email, admin only)
};

// Payload du endpoint coach (données publiques uniquement).
type MembreCoach = {
  prenom: string;
  nom: string;
  formule: string;
  package: string;
  type: string;
  statutLabel: string;
  statutCouleur: Couleur;
  statutCode: string;
  photo: string | null;
  initiales: string;
};

const DOT_BG: Record<Couleur, string> = {
  vert: "bg-green-500",
  orange: "bg-orange",
  rouge: "bg-red-500",
};
const DOT_TX: Record<Couleur, string> = {
  vert: "text-green-600",
  orange: "text-orange",
  rouge: "text-red-600",
};

const initialesDe = (prenom: string, nom: string) =>
  `${(prenom || "").trim()[0] ?? ""}${(nom || "").trim()[0] ?? ""}`.toUpperCase() ||
  "?";

function itemFromAdherent(a: Adherent): TrombiItem {
  const st = statutTrombi(a);
  return {
    key: a.id,
    href: `/admin/adherents/${a.id}`,
    prenom: formaterPrenom(a.prenom),
    nom: formaterNom(a.nom),
    formule: formuleLabel(a.package, a.option_prepa_physique),
    pkg: a.package,
    formuleCode: formuleCle(a.package, a.option_prepa_physique),
    type: a.type_adherent,
    statutCode: st.code,
    statutCouleur: st.couleur,
    statutLabel: st.label,
    photo: a.photo_url,
    initiales: initialesDe(a.prenom, a.nom),
  };
}

function itemFromCoach(m: MembreCoach, i: number): TrombiItem {
  return {
    key: `c${i}`,
    href: null, // coach : non cliquable
    prenom: m.prenom,
    nom: m.nom,
    formule: m.formule,
    pkg: m.package,
    // Payload coach minimal (pas le booléen prépa) : on dérive la clé formule du
    // package + du libellé (formuleLabel est déterministe → « … Prépa » fiable).
    formuleCode: formuleCle(
      m.package as PackageType | null,
      m.package === "boxe_classique" && /Prépa/i.test(m.formule),
    ),
    type: m.type,
    statutCode: m.statutCode,
    statutCouleur: m.statutCouleur,
    statutLabel: m.statutLabel,
    photo: m.photo,
    initiales: m.initiales,
  };
}

export function Trombinoscope() {
  const { adherents, loading: adminLoading, selectedSaison } = useSaisonAdmin();

  // Rôle résolu côté client (localStorage). Détermine la source de données et
  // l'interactivité des cartes.
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => setRole(getAdminRole()), []);
  const isCoach = role === "coach";

  const [exporting, setExporting] = useState(false);
  const [confirmExport, setConfirmExport] = useState(false);

  // [027] Filtres combinables, persistés dans l'URL (restaurés au retour). Même pour
  // le coach : ses propres filtres (sur ses propres données), jamais d'autres champs.
  const { valeurs, set, reset, actifs: actifsFiltres } = useFiltresUrl({
    q: { def: "" },
    type: { def: "all", valide: ["all", "adulte", "jeune"] },
    statut: { def: "all", valide: STATUT_FILTRE_OPTIONS.map(([v]) => v) },
    formule: { def: "all", valide: FORMULE_FILTRE_OPTIONS.map(([v]) => v) },
  });
  const q = valeurs.q;
  const type = valeurs.type;
  const statut = valeurs.statut as StatutFiltre;
  const formule = valeurs.formule;
  useEffect(() => {
    try { sessionStorage.setItem("retour:liste", `${window.location.pathname}${window.location.search}`); } catch { /* privé */ }
  }, [valeurs]);

  // Données coach — chargées UNIQUEMENT en mode coach, depuis l'endpoint
  // minimal. La vue coach n'appelle jamais /api/adherents ni useSaisonAdmin()
  // pour les données membres.
  const [coachMembres, setCoachMembres] = useState<MembreCoach[]>([]);
  const [coachLoading, setCoachLoading] = useState(true);
  useEffect(() => {
    if (!isCoach) return;
    setCoachLoading(true);
    fetch(
      `/api/coach/trombinoscope?saison=${encodeURIComponent(selectedSaison)}`,
      { headers: adminAuthHeaders(), cache: "no-store" },
    )
      .then((r) => r.json())
      .then((d) => setCoachMembres(d.membres ?? []))
      .catch(() => setCoachMembres([]))
      .finally(() => setCoachLoading(false));
  }, [isCoach, selectedSaison]);

  // Liste d'items unifiée (triée A→Z) selon le rôle.
  const actifs = useMemo<TrombiItem[]>(() => {
    if (isCoach) return coachMembres.map(itemFromCoach); // déjà triés serveur
    return adherents
      // Trombi élargi : inscription signée + photo, payé OU non (helper dédié,
      // PAS estActifCompte qui exclut les paniers carte non finalisés).
      .filter(estVisibleTrombi)
      .map(itemFromAdherent)
      .sort(
        (a, b) =>
          a.nom.localeCompare(b.nom, "fr", { sensitivity: "base" }) ||
          a.prenom.localeCompare(b.prenom, "fr", { sensitivity: "base" }),
      );
  }, [isCoach, coachMembres, adherents]);

  const loading = isCoach ? coachLoading : adminLoading;

  // Champs de recherche étendus (nom, adresse, emails) — ADMIN uniquement, depuis
  // la liste déjà chargée. En COACH : jamais construits (les données coach ne
  // contiennent ni adresse ni email) → la recherche reste limitée au nom/prénom.
  const champsMap = useMemo(
    () => (isCoach ? null : construireChampsParAdherent(adherents)),
    [isCoach, adherents],
  );

  // Filtrage multi-critères, réactif (côté client). La recherche texte passe par
  // la SOURCE UNIQUE correspondRecherche ; l'indice (adresse/email) n'existe que
  // côté admin (champs étendus), jamais côté coach.
  const filtres = useMemo(() => {
    const out: TrombiItem[] = [];
    for (const a of actifs) {
      if (type !== "all" && a.type !== type) continue;
      if (formule !== "all" && a.formuleCode !== formule) continue;
      if (!matchStatutFiltre(a.statutCode as TrombiStatutCode, statut)) continue;
      let indice: IndiceRecherche | null = null;
      if (q.trim()) {
        const champs = isCoach ? champsNomPrenom(a.prenom, a.nom) : champsMap?.get(a.key) ?? champsNomPrenom(a.prenom, a.nom);
        const res = correspondRecherche(q, champs);
        if (!res.ok) continue;
        indice = res.indice;
      }
      out.push({ ...a, indice });
    }
    return out;
  }, [actifs, type, formule, statut, q, isCoach, champsMap]);

  // [027] Position restaurée au retour + puces des filtres actifs.
  useScrollRestore(!loading && filtres.length > 0);
  const labelDe = (opts: readonly [string, string][], v: string) => opts.find(([val]) => val === v)?.[1] ?? v;
  const chips: Chip[] = [];
  if (q.trim()) chips.push({ cle: "q", label: `Recherche : ${q.trim()}`, onRetirer: () => set("q", "") });
  if (type !== "all") chips.push({ cle: "type", label: labelDe([["adulte", "Adultes"], ["jeune", "Jeunes"]], type), onRetirer: () => set("type", "all") });
  if (statut !== "all") chips.push({ cle: "statut", label: labelDe(STATUT_FILTRE_OPTIONS, statut), onRetirer: () => set("statut", "all") });
  if (formule !== "all") chips.push({ cle: "formule", label: labelDe(FORMULE_FILTRE_OPTIONS, formule), onRetirer: () => set("formule", "all") });

  async function exportPdf() {
    setExporting(true);
    try {
      const res = await fetch(`/api/admin/trombinoscope`, {
        method: "POST",
        headers: { ...adminAuthHeaders(), "Content-Type": "application/json" },
        // Admin : liste d'ids EXACTEMENT affichée. Coach : pas d'ids (pas
        // d'accès aux ids) → roster complet de la saison.
        body: JSON.stringify(
          isCoach
            ? { saison: selectedSaison }
            : { ids: filtres.map((a) => a.key), saison: selectedSaison },
        ),
      });
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `trombinoscope-punching-boxe.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      alert("L'export PDF a échoué. Réessayez.");
    } finally {
      setExporting(false);
    }
  }

  const selCls =
    "w-full rounded-full border border-line bg-white px-3 py-2 text-sm text-ink outline-none focus:border-orange";
  const filtresActifs = actifsFiltres.filter((k) => k !== "q").length;

  return (
    <div>
      <PageHeader
        title="Trombinoscope"
        count={
          <>
            {filtres.length} adhérent{filtres.length > 1 ? "s" : ""}
            {filtres.length !== actifs.length ? ` / ${actifs.length}` : ""}
          </>
        }
        actions={
          // Export PDF : icône (infobulle + confirmation), desktop comme mobile,
          // visuellement cohérent avec l'export CSV d'Adhérents (neutre).
          <IconButton
            icon={<FileText className="h-5 w-5" />}
            label="Exporter en PDF"
            onClick={() => setConfirmExport(true)}
            disabled={exporting || filtres.length === 0}
          />
        }
      />

      {confirmExport && (
        <ConfirmDialog
          title="Exporter le trombinoscope en PDF ?"
          message={
            <>
              {filtres.length} adhérent{filtres.length > 1 ? "s" : ""}, filtres actuels
              appliqués.
            </>
          }
          confirmLabel="Exporter"
          busy={exporting}
          onCancel={() => setConfirmExport(false)}
          onConfirm={() => {
            setConfirmExport(false);
            exportPdf();
          }}
        />
      )}

      {/* Recherche + filtres — mobile : feuille de filtres ; desktop : inline. */}
      <FiltresBar
        className="mt-5"
        q={q}
        onQ={(v) => set("q", v)}
        placeholder={isCoach ? "Rechercher un nom…" : "Nom, prénom, adresse ou email"}
        activeCount={filtresActifs}
        onReset={reset}
      >
        <select value={type} onChange={(e) => set("type", e.target.value)} className={selCls}>
          <option value="all">Tous types</option>
          <option value="adulte">Adultes</option>
          <option value="jeune">Jeunes</option>
        </select>
        <select value={statut} onChange={(e) => set("statut", e.target.value)} className={selCls}>
          {STATUT_FILTRE_OPTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <select value={formule} onChange={(e) => set("formule", e.target.value)} className={selCls}>
          {FORMULE_FILTRE_OPTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </FiltresBar>

      {/* [027] Puces des filtres actifs. */}
      <FiltresChips chips={chips} onToutEffacer={reset} />

      {/* [025] Légende des couleurs (pastille) — même sémantique admin ↔ coach. */}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-smoke">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-green-500" /> Payé</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-orange" /> En attente / à vérifier</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-red-500" /> À régler / échec</span>
      </div>

      {loading ? (
        <div className="mt-10 flex justify-center">
          <span className="h-8 w-8 animate-spin rounded-full border-2 border-ink/20 border-t-orange" />
        </div>
      ) : filtres.length === 0 ? (
        <p className="mt-10 text-center text-sm text-smoke">
          Aucun adhérent ne correspond à ces filtres.
        </p>
      ) : (
        <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {filtres.map((a) => {
            const carte = (
              <>
                <div className="relative aspect-square overflow-hidden bg-paper-2">
                  {a.photo ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={a.photo}
                      alt={`${a.prenom} ${a.nom}`}
                      loading="lazy"
                      decoding="async"
                      className={`h-full w-full object-cover ${
                        a.href
                          ? "transition-transform duration-300 group-hover:scale-105"
                          : ""
                      }`}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center font-display text-4xl font-black text-line">
                      {a.initiales}
                    </div>
                  )}
                </div>
                <div className="p-3">
                  <p className="truncate text-sm font-bold text-ink">
                    {a.prenom} {a.nom}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-smoke">
                    {a.formule}
                  </p>
                  {indiceAffichable(a.indice ?? null) && (
                    <p className="mt-0.5 truncate text-xs text-orange" title={texteIndice(a.indice!)}>
                      {texteIndice(a.indice!)}
                    </p>
                  )}
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <span
                      className={`h-2.5 w-2.5 shrink-0 rounded-full ${DOT_BG[a.statutCouleur]}`}
                    />
                    <span
                      className={`truncate text-xs font-semibold ${DOT_TX[a.statutCouleur]}`}
                    >
                      {a.statutLabel}
                    </span>
                  </div>
                </div>
              </>
            );

            // Admin : carte cliquable + animation de survol. Coach : carte
            // statique (pas de <Link>, pas de hover).
            return a.href ? (
              <Link
                key={a.key}
                href={a.href}
                className="focus-ring group block overflow-hidden rounded-2xl border border-line bg-white transition-all duration-200 hover:-translate-y-0.5 hover:border-orange/40 hover:shadow-lg"
              >
                {carte}
              </Link>
            ) : (
              <div
                key={a.key}
                className="block overflow-hidden rounded-2xl border border-line bg-white"
              >
                {carte}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
