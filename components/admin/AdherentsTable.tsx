"use client";
import { formaterPrenom, formaterNom } from "@/lib/noms";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSaisonAdmin } from "./SaisonContext";
import { PaiementStatut } from "./StatutBadge";
import { CreerAdherentModal } from "./CreerAdherentModal";
import { PageHeader } from "./PageHeader";
import { FiltresBar } from "./FiltresBar";
import { ScrollX } from "@/components/ui/ScrollX";
import { IconButton } from "@/components/ui/IconButton";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Download } from "lucide-react";
import { estEmailValide } from "@/lib/email-format";
import { getAdminRole } from "@/lib/admin-auth";
import { ConfirmEspecesListeModal } from "./ConfirmEspecesListeModal";
import { euro, formuleLabel, formuleCle, FORMULE_FILTRE_OPTIONS } from "@/lib/pricing";
import {
  statutTrombi,
  matchStatutFiltre,
  STATUT_FILTRE_OPTIONS,
  type StatutFiltre,
} from "@/lib/paiement";
import { OPTION_SUPPLEMENTAIRE } from "@/lib/constants";
import { evaluerDossier } from "@/lib/dossier";
import { formatTelephone } from "@/lib/telephone";
import {
  construireChampsParAdherent,
  correspondRecherche,
  indiceAffichable,
  texteIndice,
  type IndiceRecherche,
} from "@/lib/recherche-adherent";
import { useFiltresUrl, useScrollRestore } from "@/lib/filtres-url";
import { FiltresChips, type Chip } from "./FiltresChips";
import type { Adherent } from "@/lib/types";

// Valeurs autorisées (validation des paramètres d'URL ; valeur inconnue → ignorée).
const TYPE_OPTS: [string, string][] = [["all", "Tous types"], ["adulte", "Adultes"], ["jeune", "Jeunes"]];
const EMAIL_OPTS: [string, string][] = [["all", "Tous emails"], ["invalides", "Emails invalides / vides"]];

// [025] Total RÉEL affiché = cotisation (montant_total) + suppléments de changement
// de formule actifs − remboursements. Source unique du total en liste (dérivé).
const totalReelAdherent = (a: Adherent) =>
  Math.round(((a.montant_total || 0) + (a.supplements_total || 0) - (a.montant_rembourse || 0)) * 100) / 100;

export function AdherentsTable() {
  const { adherents, loading, error, refresh } = useSaisonAdmin();
  // Re-synchronise à l'affichage de la liste : en revenant d'une fiche, le badge
  // "New" (vu_par_admin posé à la 1re consultation) doit refléter l'état à jour.
  // Revalidation en arrière-plan (données du contexte affichées immédiatement) :
  // au retour d'une fiche, statut/badge se re-synchronisent sans re-spinner.
  useEffect(() => {
    refresh({ silent: true });
  }, [refresh]);
  // [027] Filtres + recherche persistés dans l'URL (restaurés au retour sur une fiche,
  // par le bouton retour app/navigateur/geste mobile ; lien partagé = même vue).
  const { valeurs, set, reset, actifs } = useFiltresUrl({
    q: { def: "" },
    type: { def: "all", valide: TYPE_OPTS.map(([v]) => v) },
    statut: { def: "all", valide: STATUT_FILTRE_OPTIONS.map(([v]) => v) },
    formule: { def: "all", valide: FORMULE_FILTRE_OPTIONS.map(([v]) => v) },
    email: { def: "all", valide: EMAIL_OPTS.map(([v]) => v) },
  });
  const q = valeurs.q;
  const type = valeurs.type;
  const statut = valeurs.statut as StatutFiltre;
  const formule = valeurs.formule;
  const emailFiltre = valeurs.email;
  // Mémorise l'URL de la liste (filtres inclus) pour le « Retour à la liste » de la
  // fiche (le bouton retour du navigateur restaure déjà l'URL, ceci couvre le lien app).
  useEffect(() => {
    try { sessionStorage.setItem("retour:liste", `${window.location.pathname}${window.location.search}`); } catch { /* privé */ }
  }, [valeurs]);
  // Création admin (tarif/durée libres) — bouton réservé à l'admin.
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => setRole(getAdminRole()), []);
  const [creerOpen, setCreerOpen] = useState(false);
  const [confirmExport, setConfirmExport] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  // Badge « Filtres » = filtres actifs HORS recherche texte.
  const filtresActifs = actifs.filter((k) => k !== "q").length;
  const [encaisseMap, setEncaisseMap] = useState<Record<string, number>>({});
  const [paidEcheancesMap, setPaidEcheancesMap] = useState<
    Record<string, number>
  >({});

  // Somme encaissée + nombre d'échéances payées (par adhérent).
  useEffect(() => {
    fetch("/api/paiements", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const enc: Record<string, number> = {};
        const paid: Record<string, number> = {};
        for (const p of (d.paiements ?? []) as {
          adherent_id: string;
          montant: number;
          montant_rembourse: number | null;
          statut: string;
          numero_echeance: number | null;
        }[]) {
          // Encaissé NET = payé − remboursé (lignes payées + remboursées).
          if (p.statut === "paye" || p.statut === "rembourse") {
            enc[p.adherent_id] =
              (enc[p.adherent_id] ?? 0) +
              Number(p.montant || 0) -
              Number(p.montant_rembourse || 0);
          }
          // X = échéances NUMÉROTÉES encaissées (exclut la ligne adhésion
          // numero=null). Une échéance remboursée a bien été prélevée → comptée.
          if (
            p.numero_echeance != null &&
            (p.statut === "paye" || p.statut === "rembourse")
          ) {
            paid[p.adherent_id] = (paid[p.adherent_id] ?? 0) + 1;
          }
        }
        setEncaisseMap(enc);
        setPaidEcheancesMap(paid);
      })
      .catch(() => {});
  }, []);

  // Champs de recherche étendus (nom, adresse, emails adhérent/parent/foyer) —
  // SOURCE UNIQUE partagée avec le Trombinoscope. Admin uniquement (cette liste
  // n'est jamais chargée pour un coach : /api/adherents est fail-closed).
  const champsMap = useMemo(() => construireChampsParAdherent(adherents), [adherents]);

  const { filtered, indices } = useMemo(() => {
    const indices = new Map<string, IndiceRecherche | null>();
    const filtered = adherents.filter((a) => {
      const { ok, indice } = correspondRecherche(q, champsMap.get(a.id) ?? []);
      if (!ok) return false;
      const matchType = type === "all" || a.type_adherent === type;
      // Filtre statut harmonisé : même granularité que le trombi (via statutTrombi).
      const matchStatut = matchStatutFiltre(statutTrombi(a).code, statut);
      // Filtre formule harmonisé : 3 formules mutuellement exclusives.
      const matchFormule =
        formule === "all" ||
        formuleCle(a.package, a.option_prepa_physique) === formule;
      // Emails invalides / vides (liste intelligente pour correction).
      const matchEmail = emailFiltre === "all" || !estEmailValide(a.email);
      if (!(matchType && matchStatut && matchFormule && matchEmail)) return false;
      indices.set(a.id, indice);
      return true;
    });
    return { filtered, indices };
  }, [adherents, q, type, statut, formule, emailFiltre, champsMap]);

  // [027] Position de défilement restaurée au retour (une fois la liste peinte).
  useScrollRestore(!loading && filtered.length > 0);

  // [027] Puces des filtres actifs (libellés = options existantes).
  const labelDe = (opts: readonly [string, string][], v: string) => opts.find(([val]) => val === v)?.[1] ?? v;
  const chips: Chip[] = [];
  if (q.trim()) chips.push({ cle: "q", label: `Recherche : ${q.trim()}`, onRetirer: () => set("q", "") });
  if (type !== "all") chips.push({ cle: "type", label: labelDe(TYPE_OPTS, type), onRetirer: () => set("type", "all") });
  if (statut !== "all") chips.push({ cle: "statut", label: labelDe(STATUT_FILTRE_OPTIONS, statut), onRetirer: () => set("statut", "all") });
  if (formule !== "all") chips.push({ cle: "formule", label: labelDe(FORMULE_FILTRE_OPTIONS, formule), onRetirer: () => set("formule", "all") });
  if (emailFiltre !== "all") chips.push({ cle: "email", label: labelDe(EMAIL_OPTS, emailFiltre), onRetirer: () => set("email", "all") });

  // [P1] Le clic n'encaisse plus en un geste : il ouvre une modale (Tout encaisser /
  // Encaisser une partie), via le composant partagé et la même route admin.
  const [especesModal, setEspecesModal] = useState<Adherent | null>(null);

  function exportCsv() {
    const headers = [
      "Nom",
      "Prénom",
      "Email",
      "Téléphone",
      "Type",
      "Formule",
      "Statut",
      "Mode",
      "Montant",
      ...(OPTION_SUPPLEMENTAIRE.actif ? [OPTION_SUPPLEMENTAIRE.labelCourt] : []),
      "Date",
    ];
    const rows = filtered.map((a) => [
      a.nom,
      a.prenom,
      a.email,
      formatTelephone(a.telephone),
      a.type_adherent ?? "",
      formuleLabel(a.package, a.option_prepa_physique),
      a.statut_paiement,
      a.mode_paiement ?? "",
      String(totalReelAdherent(a)),
      ...(OPTION_SUPPLEMENTAIRE.actif
        ? [a.option_prepa_physique ? "oui" : "non"]
        : []),
      new Date(a.created_at).toLocaleDateString("fr-FR"),
    ]);
    const csv = [headers, ...rows]
      .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(";"))
      .join("\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `adherents-punching-boxe.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div>
      <PageHeader
        title="Adhérents"
        count={
          <>
            {filtered.length} / {adherents.length} adhérent
            {adherents.length > 1 ? "s" : ""}
          </>
        }
        description="Suivez l'avancée des dossiers, validez ou refusez les pièces, contrôlez les paiements. Depuis une fiche, envoyez un mail (message libre ou modèle), gérez un remboursement ou mettez fin à une inscription."
        actions={
          <>
            {role === "admin" && (
              <button
                onClick={() => setCreerOpen(true)}
                className="whitespace-nowrap rounded-full bg-orange px-3 py-2 text-sm font-bold text-white transition-colors hover:brightness-95 md:px-5 md:py-2.5"
              >
                + Créer<span className="hidden md:inline"> un adhérent</span>
              </button>
            )}
            {/* Export : icône (infobulle + confirmation), desktop comme mobile. */}
            <IconButton
              icon={<Download className="h-5 w-5" />}
              label="Exporter en CSV"
              onClick={() => setConfirmExport(true)}
              disabled={!filtered.length}
            />
          </>
        }
      />

      {confirmExport && (
        <ConfirmDialog
          title="Exporter en CSV ?"
          message={
            <>
              {filtered.length} adhérent{filtered.length > 1 ? "s" : ""} (filtres actuels
              appliqués) seront exportés dans un fichier CSV.
            </>
          }
          confirmLabel="Exporter"
          onCancel={() => setConfirmExport(false)}
          onConfirm={() => {
            exportCsv();
            setConfirmExport(false);
          }}
        />
      )}

      {flash && (
        <div className="mt-4 rounded-xl bg-green-50 p-4 text-sm font-semibold text-green-700">
          {flash}
        </div>
      )}

      {creerOpen && (
        <CreerAdherentModal
          onClose={() => setCreerOpen(false)}
          onCreated={(email) => {
            setFlash(
              `Dossier créé — un mail d'activation a été envoyé à ${email}.`,
            );
            refresh({ silent: true });
            window.setTimeout(() => setFlash(null), 6000);
          }}
        />
      )}

      {/* Recherche + filtres — mobile : recherche pleine largeur + feuille de
          filtres ; desktop (md+) : filtres inline. */}
      <FiltresBar
        className="mt-6"
        q={q}
        onQ={(v) => set("q", v)}
        placeholder="Nom, prénom, adresse ou email"
        activeCount={filtresActifs}
        onReset={reset}
      >
        <Select value={type} onChange={(v) => set("type", v)} options={TYPE_OPTS} />
        <Select value={statut} onChange={(v) => set("statut", v)} options={STATUT_FILTRE_OPTIONS} />
        <Select value={formule} onChange={(v) => set("formule", v)} options={FORMULE_FILTRE_OPTIONS} />
        <Select value={emailFiltre} onChange={(v) => set("email", v)} options={EMAIL_OPTS} />
      </FiltresBar>

      {/* [027] Puces des filtres actifs (le panneau peut rester fermé). */}
      <FiltresChips chips={chips} onToutEffacer={reset} />

      {error && (
        <div className="mt-6 rounded-xl bg-amber-50 p-4 text-sm text-amber-800">
          {error}
        </div>
      )}

      <div className="mt-6">
        {loading ? (
          <div className="flex h-40 items-center justify-center rounded-[1.5rem] border border-line bg-white">
            <span className="h-7 w-7 animate-spin rounded-full border-2 border-ink/20 border-t-orange" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-[1.5rem] border border-line bg-white p-12 text-center text-smoke">
            Aucun adhérent trouvé.
          </div>
        ) : (
          <>
            {/* Desktop (lg+) : tableau inchangé, défilement horizontal si besoin. */}
            <div className="hidden lg:block">
              <ScrollX className="overflow-x-auto rounded-[1.5rem] border border-line bg-white">
          <table className="w-full min-w-[58rem] table-fixed text-left text-sm">
            <colgroup>
              <col className="w-[192px]" />
              <col className="w-[68px]" />
              <col className="w-[156px]" />
              <col className="w-[88px]" />
              <col className="w-[92px]" />
              <col className="w-[100px]" />
              <col className="w-[84px]" />
              <col className="w-[148px]" />
            </colgroup>
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-wide text-smoke">
                <th className="px-3 py-3 text-left font-bold">Adhérent</th>
                <th className="px-2 py-3 text-center font-bold">Type</th>
                <th className="px-2 py-3 text-center font-bold">Statut</th>
                <th className="px-2 py-3 text-center font-bold">Montant</th>
                <th className="px-2 py-3 text-center font-bold">Encaissé</th>
                <th className="px-2 py-3 text-center font-bold">Options</th>
                <th className="px-2 py-3 text-center font-bold">Date</th>
                <th className="px-2 py-3 text-center font-bold">Action</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((a) => (
                <Row
                  key={a.id}
                  a={a}
                  indice={indices.get(a.id) ?? null}
                  encaisse={encaisseMap[a.id] ?? 0}
                  paidEcheances={paidEcheancesMap[a.id] ?? 0}
                  onConfirm={() => setEspecesModal(a)}
                />
              ))}
            </tbody>
          </table>
              </ScrollX>
            </div>

            {/* Mobile (< lg) : cartes empilées, aucun scroll horizontal. */}
            <ul className="space-y-3 lg:hidden">
              {filtered.map((a) => (
                <MobileCard
                  key={a.id}
                  a={a}
                  indice={indices.get(a.id) ?? null}
                  paidEcheances={paidEcheancesMap[a.id] ?? 0}
                />
              ))}
            </ul>
          </>
        )}
      </div>

      {especesModal && (
        <ConfirmEspecesListeModal
          adherent={especesModal}
          onClose={() => setEspecesModal(null)}
          onChanged={refresh}
        />
      )}
    </div>
  );
}

function Row({
  a,
  indice,
  encaisse,
  paidEcheances,
  onConfirm,
}: {
  a: Adherent;
  indice: IndiceRecherche | null;
  encaisse: number;
  paidEcheances: number;
  onConfirm: () => void;
}) {
  const isNew = isNewAdherent(a);
  return (
    <tr className="border-b border-line align-middle last:border-0 hover:bg-paper-2">
      <td className="px-3 py-3">
        <Link href={`/admin/adherents/${a.id}`} className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-paper-2 text-xs font-bold text-smoke">
            {a.photo_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={a.photo_url} alt="" className="h-full w-full object-cover" />
            ) : (
              `${a.prenom[0] ?? ""}${a.nom[0] ?? ""}`
            )}
          </span>
          <span className="block min-w-0 flex-1">
            <span className="flex items-center gap-1.5 font-semibold text-ink">
              <span className="truncate">
                {formaterPrenom(a.prenom)} {formaterNom(a.nom)}
              </span>
              {isNew && (
                <span className="shrink-0 rounded-full bg-orange px-1.5 py-0.5 text-[0.55rem] font-bold uppercase tracking-wide text-white">
                  New
                </span>
              )}
            </span>
            <span className="block truncate text-xs text-smoke">{a.email}</span>
            {indiceAffichable(indice) && (
              <span className="block truncate text-xs text-orange" title={texteIndice(indice!)}>{texteIndice(indice!)}</span>
            )}
          </span>
        </Link>
      </td>
      <td className="px-2 py-3 text-center capitalize text-smoke">
        {a.type_adherent ?? "—"}
      </td>
      <td className="px-2 py-3">
        <div className="flex flex-col items-center gap-1.5">
          <PaiementStatut adherent={a} paidEcheances={paidEcheances} />
          <DocsBadge statut={evaluerDossier(a).statut} />
        </div>
      </td>
      <td className="px-2 py-3 text-center font-display font-bold tabular-nums text-ink">
        {euro(totalReelAdherent(a))}
      </td>
      <td className="px-2 py-3 text-center font-display font-bold tabular-nums text-green-600">
        {euro(encaisse)}
      </td>
      <td className="truncate px-2 py-3 text-center text-xs text-smoke">
        {formuleLabel(a.package, a.option_prepa_physique)}
        {a.nouveau_membre ? " · Nouveau" : ""}
      </td>
      <td className="whitespace-nowrap px-2 py-3 text-center text-xs text-smoke">
        {new Date(a.created_at).toLocaleDateString("fr-FR")}
      </td>
      <td className="px-2 py-3 text-center">
        {a.mode_paiement === "especes" && a.statut_paiement === "en_attente" ? (
          <button
            onClick={onConfirm}
            className="whitespace-nowrap rounded-full bg-ink px-2 py-1 text-xs font-bold text-white transition-colors hover:bg-orange"
          >
            Confirmer espèces
          </button>
        ) : (
          <Link
            href={`/admin/adherents/${a.id}`}
            className="text-xs font-bold text-orange"
          >
            Voir →
          </Link>
        )}
      </td>
    </tr>
  );
}

// Badge "Nouveau" : inscrit depuis moins de 48h ET jamais consulté par l'admin.
// Dès que la fiche est ouverte (vu_par_admin = true), le badge disparaît.
function isNewAdherent(a: Adherent): boolean {
  return (
    !a.vu_par_admin &&
    Date.now() - new Date(a.created_at).getTime() < 48 * 60 * 60 * 1000
  );
}

// Carte adhérent — affichage MOBILE (< lg). Même navigation, mêmes sources de
// statut que le tableau (PaiementStatut + evaluerDossier), zéro divergence.
function MobileCard({
  a,
  indice,
  paidEcheances,
}: {
  a: Adherent;
  indice: IndiceRecherche | null;
  paidEcheances: number;
}) {
  const isNew = isNewAdherent(a);
  return (
    <li>
      <Link
        href={`/admin/adherents/${a.id}`}
        className="block rounded-2xl border border-line bg-white p-4 transition-all hover:-translate-y-0.5 hover:border-orange/40 hover:shadow-md active:scale-[0.99]"
      >
        <div className="flex items-center gap-3">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-paper-2 text-sm font-bold text-smoke">
            {a.photo_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={a.photo_url} alt="" className="h-full w-full object-cover" />
            ) : (
              `${a.prenom[0] ?? ""}${a.nom[0] ?? ""}`
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <p className="truncate font-bold text-ink">
                {formaterPrenom(a.prenom)} {formaterNom(a.nom)}
              </p>
              {isNew && (
                <span className="shrink-0 rounded-full bg-orange px-1.5 py-0.5 text-[0.55rem] font-bold uppercase tracking-wide text-white">
                  New
                </span>
              )}
            </div>
            <p className="truncate text-xs text-smoke">{a.email}</p>
            {indiceAffichable(indice) && (
              <p className="truncate text-xs text-orange">{texteIndice(indice!)}</p>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[0.65rem] font-bold uppercase tracking-wide text-smoke">
            {a.type_adherent === "jeune"
              ? "Jeune"
              : a.type_adherent === "adulte"
                ? "Adulte"
                : "À compléter"}
          </span>
          <PaiementStatut adherent={a} paidEcheances={paidEcheances} />
          <DocsBadge statut={evaluerDossier(a).statut} />
        </div>
      </Link>
    </li>
  );
}

// Badge documents à 3 états (aligné sur evaluerDossier).
function DocsBadge({ statut }: { statut: "valide" | "presque" | "incomplet" }) {
  const map = {
    valide: { cls: "bg-green-100 text-green-700", label: "Docs ✓" },
    presque: { cls: "bg-orange-50 text-orange", label: "Docs ⚠️" },
    incomplet: { cls: "bg-red-100 text-red-700", label: "Docs ⏳" },
  }[statut];
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.65rem] font-bold ${map.cls}`}
    >
      {map.label}
    </span>
  );
}

function Select({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  options: [string, string][];
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="focus-ring w-full rounded-xl border border-line bg-white px-4 py-2.5 text-sm outline-none focus:border-orange"
    >
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
}
