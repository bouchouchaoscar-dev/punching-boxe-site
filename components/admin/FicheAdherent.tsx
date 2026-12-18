"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PaiementStatut, StatutBadge } from "./StatutBadge";
import { EnvoiMailModal } from "./EnvoiMailModal";
import { GererPaiementModal } from "./GererPaiementModal";
import { GererFormuleModal } from "./GererFormuleModal";
import { labelFormuleCle } from "@/lib/changement-formule";
import type { FormuleCle } from "@/lib/pricing";
import { HistoriqueSaisons, type HistLigne } from "./HistoriqueSaisons";

type ChangementLigne = {
  id: string;
  ancienne_formule: string | null;
  nouvelle_formule: string | null;
  source: string | null;
  montant_cents: number | null;
  mode_reglement: string | null;
  statut: string | null;
  signe_at: string | null;
  signature_requise: boolean | null;
  created_by: string | null;
  motif: string | null;
  created_at: string;
  paiement_id?: string | null;
};
import { adminAuthHeaders, getAdminRole } from "@/lib/admin-auth";
import { EncaissementEspeces } from "./EncaissementEspeces";
import { ButtonAction } from "@/components/ui/Button";
import { euro, formuleLabel, formuleCle, TARIFS } from "@/lib/pricing";
import { totalDossier, detailTotalTexte } from "@/lib/total-adherent";
import { construireHistoriquePaiements, libelleMode } from "@/lib/historique-paiements";
import { BilanPresenceModal } from "./BilanPresenceModal";
import { OPTION_SUPPLEMENTAIRE } from "@/lib/constants";
import { formatDateFr } from "@/lib/tarifs";
import { formatTelephone } from "@/lib/telephone";
import { estEmailValide } from "@/lib/email-format";
import { urlAvecVersion } from "@/lib/doc-version";
import { estPaiementSolde, estPaiementAFinaliser } from "@/lib/paiement";
import { formaterPrenom, formaterNom } from "@/lib/noms";
import { evaluerDossier, type DossierStatut } from "@/lib/dossier";
import { familleEchec, libelleEchecAdmin } from "@/lib/stripe-erreurs";
import type { Adherent, Paiement, StatutPaiement } from "@/lib/types";
import type { LienParente } from "@/lib/inscription";

// Ligne d'historique de remboursement (table remboursements).
type RemboursementLigne = {
  id: string;
  montant_effectif: number | null;
  canal: string | null; // 'stripe' | 'especes'
  ferme_inscription: boolean;
  created_at: string;
};

// Membre du foyer (même titulaire_id OU même foyer_id pour les comptes séparés).
type MembreFoyer = {
  id: string;
  nom: string;
  prenom: string;
  lien_parente: LienParente | null;
  type_adherent: "adulte" | "jeune" | null;
  statut_paiement: StatutPaiement;
  // Dossier rattaché via foyer_id depuis un AUTRE compte (paiement séparé).
  compte_separe?: boolean;
};

const LIEN_LABEL_COURT: Record<LienParente, string> = {
  moi: "Titulaire",
  enfant: "Enfant",
  frere_soeur: "Frère / sœur",
  conjoint: "Conjoint·e",
  autre: "Autre",
};

// Base de colonnes par document : <base>_valide (bool) + <base>_motif_refus (text).
type DocBase = "fiche" | "certificat" | "reglement" | "photo";

const MODE_LABEL: Record<string, string> = {
  stripe_1x: "Carte — 1 fois",
  stripe_2x: "Carte — 2 fois",
  stripe_3x: "Carte — 3 fois",
  stripe_4x: "Carte — 4 fois",
  especes: "Espèces",
};

const DOCS: {
  key: keyof Adherent;
  base: DocBase;
  label: string;
  obligatoire: boolean;
}[] = [
  { key: "fiche_inscription_url", base: "fiche", label: "Fiche d'inscription", obligatoire: true },
  { key: "certificat_medical_url", base: "certificat", label: "Certificat médical", obligatoire: false },
  { key: "reglement_url", base: "reglement", label: "Règlement intérieur", obligatoire: true },
  { key: "photo_url", base: "photo", label: "Photo d'identité", obligatoire: true },
];

// Une pièce affichable en aperçu image inline (détecté sur l'extension du chemin
// signé, avant le ?token). Le PDF et le HEIC (non rendu par les navigateurs hors
// Safari) restent en lien « Ouvrir → ».
function estApercuImage(url: string): boolean {
  return /\.(jpe?g|png|webp)(\?|$)/i.test(url);
}

// Motifs de refus prêts à l'emploi pour la PHOTO (un clic → pré-remplit le champ,
// modifiable avant envoi). Réutilise le mail de refus existant.
const MOTIFS_PHOTO = [
  "La photo doit être centrée sur votre visage. Utilisez le zoom de l'outil pour bien cadrer.",
  "Merci de fournir une photo récente de votre visage (un selfie convient), plutôt que votre pièce d'identité entière.",
  "Photo floue ou trop sombre. Merci d'en prendre une nouvelle, bien éclairée.",
];

export function FicheAdherent({ id }: { id: string }) {
  const router = useRouter();
  // [027] « Retour à la liste » revient à la liste FILTRÉE d'où l'on vient (URL
  // mémorisée par la liste). Défaut non filtré ; lu après montage (anti-mismatch).
  const [retourHref, setRetourHref] = useState("/admin/adherents");
  useEffect(() => {
    try {
      const r = sessionStorage.getItem("retour:liste");
      if (r && (r.startsWith("/admin/adherents") || r.startsWith("/admin/trombinoscope"))) setRetourHref(r);
    } catch { /* privé */ }
  }, []);
  // Rôle client : la suppression est réservée à l'admin (jamais coach).
  const [role, setRole] = useState<string | null>(null);
  useEffect(() => setRole(getAdminRole()), []);
  const [a, setA] = useState<Adherent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Partial<Adherent>>({});
  const [toast, setToast] = useState<string | null>(null);
  const [refusing, setRefusing] = useState<DocBase | null>(null);
  const [refuseMotif, setRefuseMotif] = useState("");
  const [paiements, setPaiements] = useState<Paiement[]>([]);
  const [famille, setFamille] = useState<MembreFoyer[]>([]);
  const [histAncien, setHistAncien] = useState<HistLigne[]>([]);
  const [relancing, setRelancing] = useState(false);
  const [relancePaiement, setRelancePaiement] = useState(false);
  const [renvoiActivBusy, setRenvoiActivBusy] = useState(false);
  const [renvoiActivAt, setRenvoiActivAt] = useState<string | null>(null);
  const [mailOpen, setMailOpen] = useState(false);
  const [gererOpen, setGererOpen] = useState(false);
  const [finOpen, setFinOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Filet humain : reconnaître/dé-reconnaître comme ancien adhérent (30 €).
  const [reconOpen, setReconOpen] = useState(false);
  const [reconBusy, setReconBusy] = useState(false);
  const [remboursements, setRemboursements] = useState<RemboursementLigne[]>([]);
  // Demande de re-signature (fiche / règlement).
  const [resignOpen, setResignOpen] = useState(false);
  const [resignDocs, setResignDocs] = useState({ fiche: false, reglement: false });
  const [resignBusy, setResignBusy] = useState(false);
  const [factureBusy, setFactureBusy] = useState(false);

  function showToast(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast(null), 3000);
  }

  async function envoyerResignature(docs: ("fiche" | "reglement")[]) {
    if (docs.length === 0) return;
    setResignBusy(true);
    try {
      const res = await fetch(
        `/api/admin/adherents/${id}/demander-resignature`,
        {
          method: "POST",
          headers: { ...adminAuthHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ docs }),
        },
      );
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(
          data.mailEnvoye === false
            ? "Demande enregistrée (email non envoyé)."
            : "Demande de re-signature envoyée.",
        );
        setResignOpen(false);
        setResignDocs({ fiche: false, reglement: false });
        await load(); // rafraîchit les flags (bandeau + bloc Documents)
      } else {
        showToast(data.error || "Échec de la demande.");
      }
    } catch {
      showToast("Erreur réseau.");
    } finally {
      setResignBusy(false);
    }
  }

  async function telechargerFacture() {
    setFactureBusy(true);
    try {
      const res = await fetch(`/api/admin/adherents/${id}/facture`, {
        headers: adminAuthHeaders(),
      });
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "facture-punching-boxe.pdf";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      showToast("Génération de la facture impossible.");
    } finally {
      setFactureBusy(false);
    }
  }

  function demanderResignature() {
    const docs = [
      resignDocs.fiche ? "fiche" : null,
      resignDocs.reglement ? "reglement" : null,
    ].filter(Boolean) as ("fiche" | "reglement")[];
    return envoyerResignature(docs);
  }

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [resA, resP, resF] = await Promise.all([
        fetch(`/api/adherents/${id}`, { cache: "no-store" }),
        fetch(`/api/adherents/${id}/paiements`, { cache: "no-store" }),
        fetch(`/api/adherents/${id}/famille`, { cache: "no-store" }),
      ]);
      const data = await resA.json();
      if (!resA.ok) throw new Error(data.error || "Introuvable.");
      setA(data.adherent);
      setForm(data.adherent);
      if (resP.ok) {
        const dp = await resP.json();
        setPaiements(dp.paiements ?? []);
      }
      if (resF.ok) {
        const df = await resF.json();
        setFamille(df.membres ?? []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur.");
    } finally {
      // Fiche affichée dès que le CŒUR (adhérent + paiements + foyer) est prêt.
      setLoading(false);
    }

    // Données SECONDAIRES (historique ancien + remboursements) : chargées en
    // parallèle et SANS bloquer l'affichage ; elles remplissent leur section
    // dès qu'elles arrivent. Best-effort.
    void Promise.all([
      fetch(`/api/admin/adherents/${id}/historique-ancien`, {
        headers: adminAuthHeaders(),
        cache: "no-store",
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setHistAncien(d.historique ?? []))
        .catch(() => {}),
      fetch(`/api/admin/adherents/${id}/remboursements`, {
        headers: adminAuthHeaders(),
        cache: "no-store",
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setRemboursements(d.remboursements ?? []))
        .catch(() => {}),
    ]);
  }, [id]);

  async function relancerPaiement() {
    setRelancing(true);
    try {
      const res = await fetch(`/api/adherents/${id}/paiements`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      await load();
      showToast(
        res.ok && data.ok
          ? "Prélèvement relancé ✓"
          : data.error || "Échec de la relance.",
      );
    } finally {
      setRelancing(false);
    }
  }

  // Relance MANUELLE du paiement (dossier carte en attente, jamais finalisé).
  // Renvoi autorisé ; l'endpoint garde la cible côté serveur.
  async function relancerPaiementCarte() {
    setRelancePaiement(true);
    try {
      const res = await fetch(`/api/admin/adherents/${id}/relancer-paiement`, {
        method: "POST",
        headers: adminAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      await load();
      showToast(
        res.ok && data.success
          ? "Relance de paiement envoyée ✓"
          : data.error || "Relance impossible.",
      );
    } finally {
      setRelancePaiement(false);
    }
  }

  // Renvoyer le lien d'activation (définition du mot de passe). Régénère un lien
  // FRAIS pour le compte existant, sans recréer compte ni dossier. Renvoi multiple
  // autorisé ; on garde la date du dernier envoi (session) pour l'affichage.
  async function renvoyerActivation() {
    if (
      !window.confirm(
        "Renvoyer le lien d'activation (définition du mot de passe) à cet adhérent ?",
      )
    )
      return;
    setRenvoiActivBusy(true);
    try {
      const res = await fetch(`/api/admin/adherents/${id}/renvoyer-activation`, {
        method: "POST",
        headers: adminAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setRenvoiActivAt(data.renvoye_at ?? new Date().toISOString());
        showToast("Lien d'activation renvoyé ✓");
      } else {
        showToast(data.error || "Renvoi impossible.");
      }
    } finally {
      setRenvoiActivBusy(false);
    }
  }

  // Fin d'inscription SANS mouvement d'argent (arrangement interne).
  async function finInscription() {
    setFinishing(true);
    try {
      const res = await fetch(`/api/admin/adherents/${id}/annuler`, {
        method: "POST",
        headers: adminAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      setFinOpen(false);
      await load();
      showToast(
        res.ok && data.success
          ? `Inscription terminée — ${data.echeancesAnnulees ?? 0} échéance(s) stoppée(s)`
          : data.error || "Action impossible.",
      );
    } finally {
      setFinishing(false);
    }
  }

  // Suppression DÉFINITIVE du dossier (doublon). Le serveur refuse (409) si des
  // paiements sont encaissés → garde-fou franc. Succès → retour à la liste.
  async function supprimerDossier() {
    setDeleting(true);
    try {
      const res = await fetch(`/api/admin/adherents/${id}/supprimer`, {
        method: "POST",
        headers: adminAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        router.replace("/admin/adherents");
      } else {
        setDeleteOpen(false);
        showToast(data.error || "Suppression impossible.");
      }
    } catch {
      setDeleteOpen(false);
      showToast("Erreur réseau.");
    } finally {
      setDeleting(false);
    }
  }

  // Bascule "ancien adhérent" (retire/rétablit les 30 €). Serveur autoritaire :
  // recalcul du montant + garde-fou "rien encaissé" côté endpoint.
  async function basculerReconnaissance() {
    const etaitNouveau = a?.nouveau_membre;
    setReconBusy(true);
    try {
      const res = await fetch(`/api/admin/adherents/${id}/reconnaissance`, {
        method: "POST",
        headers: adminAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      setReconOpen(false);
      if (res.ok && data.success) {
        await load();
        showToast(
          etaitNouveau
            ? "Reconnu comme ancien adhérent — 30 € retirés."
            : "Traité comme nouveau membre — 30 € rétablis.",
        );
      } else {
        showToast(data.error || "Action impossible.");
      }
    } catch {
      setReconOpen(false);
      showToast("Erreur réseau.");
    } finally {
      setReconBusy(false);
    }
  }

  useEffect(() => {
    load();
  }, [load]);

  // Dès que l'admin ouvre la fiche : marquer comme vue → fait disparaître
  // définitivement le badge "Nouveau" dans la liste (best-effort).
  useEffect(() => {
    fetch(`/api/adherents/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vu_par_admin: true }),
    }).catch(() => {});
  }, [id]);

  // Module Présence : séance d'essai éventuellement liée à ce dossier.
  const [essai, setEssai] = useState<{ date_seance: string; coursLabel: string | null } | null>(null);
  useEffect(() => {
    fetch(`/api/admin/presence/essai-dossier?id=${id}`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setEssai(d.essai ?? null))
      .catch(() => {});
  }, [id]);

  // [018] Historique des changements de formule + modale « Gérer la formule ».
  const [gererFormule, setGererFormule] = useState(false);
  const [changements, setChangements] = useState<ChangementLigne[]>([]);
  // [021] Historique des décalages d'échéances (admin only).
  const [decalages, setDecalages] = useState<{ id: string; created_at: string; motif: string; avant: { numero: number; montant: number; date: string }[]; apres: { numero: number; montant: number; date: string }[] }[]>([]);
  const [supplement, setSupplement] = useState<{ changementId: string; montantEuros: number; dejaEncaisse: number; reste: number; mode: string; statut: string; versements?: { id: string; montant: number; date: string | null; note: string | null }[] } | null>(null);
  // [020] Encaissement espèces de la COTISATION (récap + versements) — GET dédié.
  const [encCotisation, setEncCotisation] = useState<{ du: number; encaisse: number; reste: number } | null>(null);
  const [versementsCotisation, setVersementsCotisation] = useState<{ id: string; montant: number; date: string | null; note: string | null }[]>([]);
  const chargerChangements = useCallback(() => {
    fetch(`/api/admin/adherents/${id}/changements-formule`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { setChangements(d.changements ?? []); setSupplement(d.supplement ?? null); })
      .catch(() => {});
  }, [id]);
  useEffect(() => { chargerChangements(); }, [chargerChangements]);

  const chargerDecalages = useCallback(() => {
    fetch(`/api/admin/adherents/${id}/decaler-echeances`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setDecalages(d.decalages ?? []))
      .catch(() => {});
  }, [id]);
  useEffect(() => { chargerDecalages(); }, [chargerDecalages]);

  // [020] Récap + historique des versements espèces de la cotisation.
  const chargerEncaissement = useCallback(() => {
    fetch(`/api/admin/adherents/${id}/encaisser-especes`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        setEncCotisation(d.cotisation ?? null);
        setVersementsCotisation((d.versements ?? []).filter((v: { changementId: string | null }) => !v.changementId));
      })
      .catch(() => {});
  }, [id]);
  useEffect(() => { chargerEncaissement(); }, [chargerEncaissement]);

  async function patch(body: Record<string, unknown>) {
    setSaving(true);
    try {
      const res = await fetch(`/api/adherents/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (res.ok) {
        setA(data.adherent);
        setForm(data.adherent);
        setEditing(false);
      }
      return res.ok;
    } finally {
      setSaving(false);
    }
  }

  // Valide / dé-valide un document. Valider efface aussi son motif de refus.
  async function setDocValide(base: DocBase, valide: boolean) {
    const ok = await patch({
      [`${base}_valide`]: valide,
      ...(valide ? { [`${base}_motif_refus`]: null } : {}),
    });
    if (ok) showToast(valide ? "Document validé ✓" : "Validation retirée");
  }

  // Refuse un document avec un motif (invalide + notifie l'adhérent par email).
  async function refuserDoc(base: DocBase) {
    if (!refuseMotif.trim()) return;
    const ok = await patch({
      [`${base}_valide`]: false,
      [`${base}_motif_refus`]: refuseMotif.trim(),
    });
    if (ok) {
      setRefusing(null);
      setRefuseMotif("");
      showToast("Document refusé — adhérent notifié ✓");
    }
  }

  if (loading)
    return (
      <div className="flex h-64 items-center justify-center">
        <span className="h-8 w-8 animate-spin rounded-full border-2 border-ink/20 border-t-orange" />
      </div>
    );

  if (error || !a)
    return (
      <div className="rounded-xl bg-amber-50 p-6 text-amber-800">
        {error || "Adhérent introuvable."}
        <div className="mt-4">
          <Link href={retourHref} className="font-bold text-orange">
            ← Retour à la liste
          </Link>
        </div>
      </div>
    );

  const dossier = evaluerDossier(a);
  // X = échéances numérotées encaissées (une échéance remboursée a bien été
  // prélevée → comptée). S'actualise au fil des prélèvements cron.
  const paidEcheances = paiements.filter(
    (p) =>
      p.numero_echeance != null &&
      (p.statut === "paye" || p.statut === "rembourse"),
  ).length;

  // Un dossier avec de l'argent encaissé ne peut PAS être supprimé (le serveur
  // refuse aussi, autoritairement). Même règle que côté serveur.
  const aArgentEncaisse =
    estPaiementSolde(a) ||
    (a.echeances_payees ?? 0) >= 1 ||
    Number(a.montant_rembourse ?? 0) > 0 ||
    paiements.some((p) => p.statut === "paye" || p.statut === "rembourse");

  // Montant net encaissé (pour la pop-up de blocage). À défaut de lignes
  // paiements (ex. espèces confirmées), on retombe sur le montant total.
  const collectees = paiements.filter(
    (p) => p.statut === "paye" || p.statut === "rembourse",
  );
  const encaisseNet =
    collectees.reduce((s, p) => s + Number(p.montant || 0), 0) -
    collectees.reduce((s, p) => s + Number(p.montant_rembourse || 0), 0);
  const montantEncaisse = encaisseNet > 0 ? encaisseNet : a.montant_total;

  const isAdmin = role === "admin";

  // [025] Total RÉEL dérivé (source unique) : cotisation + suppléments actifs
  // (cas b, hors offerts) − remboursements. montant_total stocké reste la cotisation.
  const detailTotal = totalDossier({
    cotisation: Number(a.montant_total || 0),
    changements: changements as unknown as Parameters<typeof totalDossier>[0]["changements"],
    remboursements: Number(a.montant_rembourse || 0),
  });

  // Filet "ancien adhérent" : n'agit QUE si rien encaissé et non engagé (miroir
  // du garde-fou serveur, fail-safe). Sinon bouton grisé → passer par un
  // remboursement. Montant après bascule (affichage seul ; serveur autoritaire).
  const rienEncaisse =
    a.statut_paiement === "en_attente" &&
    (a.echeances_payees ?? 0) === 0 &&
    !a.engage_at &&
    !aArgentEncaisse;
  const montantApresBascule = a.nouveau_membre
    ? a.montant_total - TARIFS.adhesion
    : a.montant_total + TARIFS.adhesion;

  return (
    <div>
      <Link
        href={retourHref}
        className="text-sm font-semibold text-smoke hover:text-ink"
      >
        ← Tous les adhérents
      </Link>

      {(a.fiche_a_resigner || a.reglement_a_resigner) && (
        <div className="mt-4 flex flex-col gap-3 rounded-[1.25rem] border border-red-200 bg-red-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm font-semibold text-red-700">
            ⚠️ Une information figurant sur les documents signés a été modifiée.
            Les documents signés ne sont plus à jour. Une re-signature est
            nécessaire.
          </p>
          <button
            onClick={() => {
              // Modif d'identité => les DEUX docs sont concernés : confirmation
              // simple, sans cases à cocher (redondant ici).
              if (
                !window.confirm(
                  "Envoyer une demande de re-signature à la famille pour les documents à jour (fiche d'inscription + règlement intérieur) ?",
                )
              )
                return;
              envoyerResignature([
                ...(a.fiche_a_resigner ? (["fiche"] as const) : []),
                ...(a.reglement_a_resigner ? (["reglement"] as const) : []),
              ]);
            }}
            disabled={resignBusy}
            className="shrink-0 whitespace-nowrap rounded-full bg-red-600 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
          >
            {resignBusy ? "Envoi…" : "Demander une re-signature"}
          </button>
        </div>
      )}

      <div className="mt-4 grid gap-6 lg:grid-cols-[300px_1fr]">
        {/* Colonne gauche : photo + statut */}
        <div className="min-w-0 space-y-4">
          <div className="overflow-hidden rounded-[1.5rem] border border-line bg-white">
            <div className="relative aspect-square bg-paper-2">
              {a.photo_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={a.photo_url} alt={`${a.prenom} ${a.nom}`} className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full items-center justify-center font-display text-6xl font-black text-line">
                  {a.prenom[0]}
                  {a.nom[0]}
                </div>
              )}
            </div>
            <div className="p-5">
              <h1 className="break-words font-display text-2xl font-extrabold uppercase text-ink">
                {formaterPrenom(a.prenom)} {formaterNom(a.nom)}
              </h1>
              <p className="mt-1 text-sm capitalize text-smoke">
                {a.type_adherent ?? "En cours de complétion"} · Saison {a.saison}
              </p>
              <div className="mt-3">
                <PaiementStatut adherent={a} paidEcheances={paidEcheances} />
              </div>
              {essai && (
                <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-700">
                  Séance d&apos;essai le {new Date(essai.date_seance).toLocaleDateString("fr-FR")}
                  {essai.coursLabel ? ` · ${essai.coursLabel}` : ""}
                </p>
              )}
              {/* Reflet remboursement / litige / annulation */}
              {(a.annule_at || (a.montant_rembourse ?? 0) > 0 || a.litige) && (
                <div className="mt-3 space-y-1.5">
                  {a.annule_at && (
                    <span className="block rounded-lg bg-ink/5 px-3 py-1.5 text-xs font-bold text-ink">
                      ⛔ Fin d&apos;inscription le{" "}
                      {new Date(a.annule_at).toLocaleDateString("fr-FR")}
                    </span>
                  )}
                  {(a.montant_rembourse ?? 0) > 0 && (
                    <span className="block rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-bold text-amber-800">
                      ↩️ Remboursé {euro(a.montant_rembourse ?? 0)}
                    </span>
                  )}
                  {a.litige && (
                    <span className="block rounded-lg bg-red-50 px-3 py-1.5 text-xs font-bold text-red-700">
                      ⚠️ Litige
                      {a.litige_statut === "gagne"
                        ? " (gagné)"
                        : a.litige_statut === "perdu"
                          ? " (perdu)"
                          : " (en cours)"}
                    </span>
                  )}
                </div>
              )}
              <button
                onClick={() => setMailOpen(true)}
                className="mt-4 w-full rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-ink transition-colors hover:border-orange hover:text-orange"
              >
                Envoyer un mail
              </button>
              {/* Uniquement pour les dossiers créés par l'admin (compte à activer) :
                  sans objet pour une auto-inscription (mot de passe déjà défini). */}
              {a.cree_par_admin && (
                <>
                  <button
                    onClick={renvoyerActivation}
                    disabled={renvoiActivBusy}
                    className="mt-2 w-full rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-ink transition-colors hover:border-orange hover:text-orange disabled:opacity-50"
                  >
                    {renvoiActivBusy ? "Envoi…" : "Renvoyer le lien d'activation"}
                  </button>
                  {renvoiActivAt && (
                    <p className="mt-1 text-center text-xs text-smoke">
                      Dernier envoi : {new Date(renvoiActivAt).toLocaleString("fr-FR")}
                    </p>
                  )}
                </>
              )}
              <button
                onClick={() => setGererOpen(true)}
                className="mt-2 w-full rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-ink transition-colors hover:border-orange hover:text-orange"
              >
                Gérer le paiement
              </button>
              {!a.annule_at && (
                <button
                  onClick={() => setFinOpen(true)}
                  className="mt-2 w-full rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-red-600 transition-colors hover:border-red-300 hover:bg-red-50"
                >
                  Fin d&apos;inscription
                </button>
              )}
            </div>
          </div>

          {/* Paiement */}
          <div className="rounded-[1.5rem] border border-line bg-white p-5">
            <h3 className="text-xs font-bold uppercase tracking-wide text-smoke">
              Paiement
            </h3>
            <p className="font-display mt-2 text-3xl font-black text-orange">
              {euro(detailTotal.total)}
            </p>
            {detailTotal.supplements.length > 0 && (
              <p className="mt-1 text-xs text-smoke">
                {detailTotalTexte(detailTotal, euro)}
              </p>
            )}
            <p className="mt-1 text-sm text-smoke">
              {a.mode_paiement === "especes"
                ? MODE_LABEL.especes
                : a.nb_echeances > 1
                  ? `Carte — ${a.nb_echeances} fois`
                  : a.mode_paiement
                    ? (MODE_LABEL[a.mode_paiement] ?? a.mode_paiement)
                    : "Mode à choisir au paiement"}
            </p>
            {/* [020] Affiché pour TOUT dossier espèces non annulé — y compris soldé
                (confirme_especes) : le récap « Soldé » + l'historique des versements
                avec suppression servent de « annuler » après un « Tout encaisser ». */}
            {a.mode_paiement === "especes" && !a.annule_at && encCotisation && (
              <EncaissementEspeces
                adherentId={id}
                du={encCotisation.du}
                encaisse={encCotisation.encaisse}
                reste={encCotisation.reste}
                versements={versementsCotisation}
                onChange={() => { load(); chargerEncaissement(); }}
                showToast={showToast}
              />
            )}
          </div>

          {/* Historique des saisons — uniquement si réinscrit (ancien lié). */}
          {histAncien.length > 0 && (
            <div className="rounded-[1.5rem] border border-line bg-white p-5">
              <h3 className="font-display text-base font-extrabold uppercase text-ink">
                Historique des saisons
              </h3>
              <HistoriqueSaisons historique={histAncien} />
            </div>
          )}

          {/* Foyer — sous le bloc Paiement, dans la colonne de gauche. */}
          <FamilleCard membres={famille} currentId={a.id} />

          {/* Suppression du dossier (doublon) — ADMIN uniquement. Le clic ouvre
              une pop-up (confirmation si vide, blocage si paiements encaissés).
              Le serveur reste autoritaire (refus 409 si payé). */}
          {isAdmin && (
            <button
              onClick={() => setDeleteOpen(true)}
              className="w-full rounded-full border border-line bg-white px-4 py-2 text-sm font-semibold text-red-600 transition-colors hover:border-red-300 hover:bg-red-50"
            >
              Supprimer le dossier
            </button>
          )}
        </div>

        {/* Colonne droite : infos + documents */}
        <div className="min-w-0 space-y-6">
          <div className="rounded-[1.5rem] border border-line bg-white p-6">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-lg font-extrabold uppercase text-ink">
                Informations
              </h3>
              {!editing ? (
                <button
                  onClick={() => setEditing(true)}
                  className="text-sm font-bold text-orange"
                >
                  Modifier
                </button>
              ) : (
                <div className="flex gap-3">
                  <button
                    onClick={() => {
                      setEditing(false);
                      setForm(a);
                    }}
                    className="text-sm font-semibold text-smoke"
                  >
                    Annuler
                  </button>
                  <button
                    onClick={() => {
                      if (!estEmailValide(form.email)) {
                        showToast("Adresse email invalide");
                        return;
                      }
                      patch({
                        prenom: form.prenom,
                        nom: form.nom,
                        email: form.email,
                        telephone: form.telephone,
                        adresse: form.adresse,
                        ville: form.ville,
                        code_postal: form.code_postal,
                      });
                    }}
                    disabled={saving}
                    className="text-sm font-bold text-orange"
                  >
                    {saving ? "…" : "Enregistrer"}
                  </button>
                </div>
              )}
            </div>

            <dl className="mt-5 grid gap-x-8 gap-y-4 sm:grid-cols-2">
              <EditableInfo label="Prénom" editing={editing} value={form.prenom ?? ""} onChange={(v) => setForm({ ...form, prenom: v })} display={formaterPrenom(a.prenom)} hint="Ex : Jean-Marc" />
              <EditableInfo label="Nom" editing={editing} value={form.nom ?? ""} onChange={(v) => setForm({ ...form, nom: v })} display={formaterNom(a.nom)} hint="En majuscules" />
              <div>
                <dt className="text-xs font-bold uppercase tracking-wide text-smoke">Formule</dt>
                <dd className="mt-1 text-sm text-ink">{formuleLabel(a.package, a.option_prepa_physique)}</dd>
                {role !== "coach" && !a.annule_at && (
                  <button
                    onClick={() => setGererFormule(true)}
                    className="mt-1.5 text-xs font-bold text-orange transition-colors hover:underline"
                  >
                    Gérer la formule
                  </button>
                )}
              </div>
              {a.tarif_libre && a.date_debut && (
                <Info
                  label="Période"
                  value={`du ${formatDateFr(a.date_debut)} au ${a.date_fin ? formatDateFr(a.date_fin) : "—"}`}
                />
              )}
              <Info
                label="Date de naissance"
                value={a.date_naissance ? formatDateFr(a.date_naissance) : "—"}
              />
              <EditableInfo label="Email" editing={editing} value={form.email ?? ""} onChange={(v) => setForm({ ...form, email: v })} display={a.email} error={editing && !!(form.email ?? "").trim() && !estEmailValide(form.email) ? "Adresse email invalide" : ""} />
              <EditableInfo label="Téléphone" editing={editing} value={form.telephone ?? ""} onChange={(v) => setForm({ ...form, telephone: v })} display={a.telephone ? formatTelephone(a.telephone) : "—"} />
              <EditableInfo label="Adresse" editing={editing} value={form.adresse ?? ""} onChange={(v) => setForm({ ...form, adresse: v })} display={a.adresse ?? "—"} />
              <EditableInfo label="Code postal" editing={editing} value={form.code_postal ?? ""} onChange={(v) => setForm({ ...form, code_postal: v })} display={a.code_postal ?? "—"} />
              <EditableInfo label="Ville" editing={editing} value={form.ville ?? ""} onChange={(v) => setForm({ ...form, ville: v })} display={a.ville ?? "—"} />
              <div className="sm:col-span-2">
                <dt className="text-xs font-bold uppercase tracking-wide text-smoke">
                  Nouveau membre
                </dt>
                <dd className="mt-1 flex flex-wrap items-center gap-3 font-medium text-ink">
                  <span>{a.nouveau_membre ? "Oui" : "Non"}</span>
                  {isAdmin && (
                    <button
                      onClick={() => rienEncaisse && setReconOpen(true)}
                      disabled={!rienEncaisse}
                      title={
                        rienEncaisse
                          ? undefined
                          : "Dossier déjà payé ou engagé — pour ajuster les 30 €, utilisez la fonction de remboursement."
                      }
                      className="rounded-full border border-line bg-white px-3 py-1 text-xs font-semibold text-ink transition-colors hover:border-orange hover:text-orange disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-line disabled:hover:text-ink"
                    >
                      {a.nouveau_membre
                        ? "Reconnaître comme ancien adhérent (retirer les 30 €)"
                        : "Traiter comme nouveau membre (rétablir les 30 €)"}
                    </button>
                  )}
                </dd>
              </div>
              {OPTION_SUPPLEMENTAIRE.actif && (
                <Info
                  label={OPTION_SUPPLEMENTAIRE.label}
                  value={a.option_prepa_physique ? "Oui" : "Non"}
                />
              )}
            </dl>
          </div>

          {/* Documents */}
          <div className="rounded-[1.5rem] border border-line bg-white p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="font-display text-lg font-extrabold uppercase text-ink">
                Documents
              </h3>
              {/* Statut global DÉRIVÉ des 4 documents (certificat médical inclus). */}
              <DocsBadge statut={dossier.statut} />
            </div>
            <p className="mt-1.5 text-xs text-smoke">
              {dossier.valides}/{dossier.total} documents validés
              {dossier.statut === "valide"
                ? " — dossier complet ✅"
                : dossier.statut === "presque"
                  ? " — Certificat médical manquant"
                  : " — documents obligatoires manquants ou refusés"}
              . Le dossier est validé automatiquement une fois les 4 documents
              validés.
            </p>

            <div className="mt-5 space-y-3">
              {DOCS.map((d) => {
                const url = a[d.key] as string | null;
                // Anti-cache : URL versionnée par le timestamp de signature
                // (fiche / règlement). Change à chaque re-signature.
                const signeeAt =
                  d.base === "fiche"
                    ? a.fiche_signee_at ?? null
                    : d.base === "reglement"
                      ? a.reglement_signee_at ?? null
                      : null;
                const hrefUrl = urlAvecVersion(url, signeeAt);
                const valide = !!a[`${d.base}_valide` as keyof Adherent];
                const motifRefus = a[
                  `${d.base}_motif_refus` as keyof Adherent
                ] as string | null;
                const enRefus = refusing === d.base;
                return (
                  <div
                    key={d.key}
                    className={`rounded-xl border p-4 ${
                      url ? "border-line" : "border-dashed border-line"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-ink">
                          {d.label}
                          {!d.obligatoire && (
                            <span className="ml-2 text-xs font-normal text-smoke">
                              (facultatif)
                            </span>
                          )}
                        </p>
                        {url ? (
                          <div className="mt-1 space-y-1.5">
                            <a
                              href={hrefUrl ?? url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-block text-xs font-bold text-orange hover:underline"
                            >
                              Ouvrir →
                            </a>
                            {/* Aperçu image inline (certificat photographié) : cliquable
                                pour l'agrandir en plein écran, comme on ouvre le PDF. */}
                            {estApercuImage(hrefUrl ?? url) && (
                              <a href={hrefUrl ?? url} target="_blank" rel="noopener noreferrer" className="block">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={hrefUrl ?? url}
                                  alt={d.label}
                                  className="max-h-48 w-auto rounded-lg border border-line object-contain"
                                />
                              </a>
                            )}
                          </div>
                        ) : (
                          <span className="mt-1 inline-block rounded-full bg-paper-2 px-2.5 py-0.5 text-xs font-bold text-smoke">
                            Non fourni
                          </span>
                        )}
                      </div>

                      {url && !enRefus && (
                        <div className="flex shrink-0 items-center gap-3">
                          <label className="inline-flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              checked={valide}
                              disabled={saving}
                              onChange={(e) => setDocValide(d.base, e.target.checked)}
                              className="h-4 w-4 accent-green-600"
                            />
                            <span
                              className={`text-sm font-bold ${
                                valide ? "text-green-600" : "text-ink"
                              }`}
                            >
                              ✓ Valider
                            </span>
                          </label>
                          {!valide && (
                            <button
                              onClick={() => {
                                setRefusing(d.base);
                                setRefuseMotif(motifRefus ?? "");
                              }}
                              className="text-xs font-semibold text-smoke transition-colors hover:text-red-600"
                            >
                              Refuser
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Motif existant (document refusé) */}
                    {url && !enRefus && motifRefus && !valide && (
                      <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">
                        ❌ Refusé : {motifRefus}
                      </p>
                    )}

                    {/* Saisie du motif de refus */}
                    {enRefus && (
                      <div className="mt-3">
                        {/* Motifs rapides pour la photo (un clic → pré-remplit, modifiable). */}
                        {d.base === "photo" && (
                          <div className="mb-2 flex flex-col gap-1.5">
                            {MOTIFS_PHOTO.map((m, i) => (
                              <button
                                key={i}
                                type="button"
                                onClick={() => setRefuseMotif(m)}
                                className="rounded-lg border border-line bg-white px-2.5 py-1.5 text-left text-[11px] leading-snug text-ink/70 transition-colors hover:border-orange hover:text-ink"
                              >
                                {m}
                              </button>
                            ))}
                          </div>
                        )}
                        <textarea
                          value={refuseMotif}
                          onChange={(e) => setRefuseMotif(e.target.value)}
                          rows={2}
                          placeholder="Motif du refus (ex : document non signé)…"
                          className="focus-ring w-full rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm outline-none focus:border-orange"
                        />
                        <div className="mt-2 flex items-center gap-3">
                          <button
                            onClick={() => refuserDoc(d.base)}
                            disabled={saving || !refuseMotif.trim()}
                            className="rounded-full bg-red-600 px-4 py-1.5 text-xs font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                          >
                            {saving ? "…" : "Confirmer le refus"}
                          </button>
                          <button
                            onClick={() => {
                              setRefusing(null);
                              setRefuseMotif("");
                            }}
                            className="text-xs font-semibold text-smoke hover:text-ink"
                          >
                            Annuler
                          </button>
                        </div>
                        <p className="mt-1.5 text-xs text-smoke">
                          Un email est envoyé à l&apos;adhérent pour l&apos;inviter
                          à déposer un nouveau document.
                        </p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Demander une re-signature (fiche / règlement) */}
            <div className="mt-5 border-t border-line pt-4">
              {!resignOpen ? (
                <button
                  onClick={() => setResignOpen(true)}
                  className="text-xs font-bold text-orange transition-colors hover:underline"
                >
                  Demander une re-signature
                </button>
              ) : (
                <div className="rounded-xl border border-line bg-paper-2 p-4">
                  <p className="text-sm font-semibold text-ink">
                    Demander une re-signature
                  </p>
                  <p className="mt-1 text-xs text-smoke">
                    L&apos;adhérent recevra un lien par email pour re-signer les
                    documents cochés (PDF régénérés au nom actuel du dossier).
                  </p>
                  <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
                    <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={resignDocs.fiche}
                        onChange={(e) =>
                          setResignDocs((s) => ({ ...s, fiche: e.target.checked }))
                        }
                        className="h-4 w-4 accent-orange"
                      />
                      Fiche d&apos;inscription
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={resignDocs.reglement}
                        onChange={(e) =>
                          setResignDocs((s) => ({
                            ...s,
                            reglement: e.target.checked,
                          }))
                        }
                        className="h-4 w-4 accent-orange"
                      />
                      Règlement intérieur
                    </label>
                  </div>
                  <div className="mt-3 flex items-center gap-3">
                    <button
                      onClick={demanderResignature}
                      disabled={
                        resignBusy || (!resignDocs.fiche && !resignDocs.reglement)
                      }
                      className="rounded-full bg-orange px-4 py-1.5 text-xs font-bold text-white transition-colors hover:brightness-95 disabled:opacity-50"
                    >
                      {resignBusy ? "Envoi…" : "Envoyer la demande"}
                    </button>
                    <button
                      onClick={() => {
                        setResignOpen(false);
                        setResignDocs({ fiche: false, reglement: false });
                      }}
                      className="text-xs font-semibold text-smoke transition-colors hover:text-ink"
                    >
                      Annuler
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Paiements */}
          <PaiementsCard
            adherent={a}
            paiements={paiements}
            changements={changements}
            relancing={relancing}
            onRelance={relancerPaiement}
            relancePaiementBusy={relancePaiement}
            onRelancerPaiement={relancerPaiementCarte}
          />

          {/* [028] Présences (bilan d'assiduité) */}
          <BlocPresences adherentId={a.id} />

          {/* Historique des remboursements */}
          {remboursements.length > 0 && (
            <RemboursementsCard remboursements={remboursements} />
          )}

          {/* Outil secondaire : facture / attestation (seulement si un paiement
              est validé — soldé ou ≥ 1 échéance encaissée). */}
          {(estPaiementSolde(a) || paidEcheances >= 1) && (
            <div className="rounded-[1.5rem] border border-line bg-white p-5">
              <button
                onClick={telechargerFacture}
                disabled={factureBusy}
                className="text-sm font-bold text-orange transition-colors hover:underline disabled:opacity-50"
              >
                {factureBusy
                  ? "Génération…"
                  : "Télécharger la facture / attestation"}
              </button>
              <p className="mt-1 text-xs text-smoke">
                {estPaiementSolde(a)
                  ? "Facture acquittée (paiement soldé)."
                  : "Attestation de paiement (fractionné en cours)."}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Suppression du dossier — pop-up conditionnelle : BLOCAGE si paiements
          encaissés (aligné sur le refus serveur 409), sinon confirmation. */}
      {deleteOpen &&
        (aArgentEncaisse ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4">
            <div className="w-full max-w-md rounded-[1.5rem] bg-white p-6 text-center">
              <h2 className="font-display text-xl font-extrabold uppercase text-red-700">
                Suppression impossible
              </h2>
              <p className="mt-3 text-sm text-smoke">
                ⚠️ Ce dossier a des <strong>paiements encaissés</strong>{" "}
                ({euro(montantEncaisse)}). La suppression n&apos;est pas
                possible. Pour supprimer ce dossier, effectuez d&apos;abord un{" "}
                <strong>remboursement</strong>, ou utilisez{" "}
                <strong>« Fin d&apos;inscription »</strong> — ces actions ne
                seront plus disponibles après suppression.
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-3">
                <button
                  onClick={() => setDeleteOpen(false)}
                  className="rounded-full border border-line px-5 py-2.5 text-sm font-semibold text-ink"
                >
                  Fermer
                </button>
                <button
                  onClick={() => {
                    setDeleteOpen(false);
                    setGererOpen(true);
                  }}
                  className="rounded-full bg-orange px-5 py-2.5 text-sm font-bold text-white transition-colors hover:brightness-95"
                >
                  Aller au remboursement
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4">
            <div className="w-full max-w-md rounded-[1.5rem] bg-white p-6 text-center">
              <h2 className="font-display text-xl font-extrabold uppercase text-red-700">
                Supprimer le dossier ?
              </h2>
              <p className="mt-3 text-sm text-smoke">
                Supprimer définitivement le dossier de{" "}
                <strong>
                  {formaterPrenom(a.prenom)} {formaterNom(a.nom)}
                </strong>{" "}
                ? Cette action est <strong>irréversible</strong>.
              </p>
              <div className="mt-5 flex justify-center gap-3">
                <button
                  onClick={() => setDeleteOpen(false)}
                  disabled={deleting}
                  className="rounded-full border border-line px-5 py-2.5 text-sm font-semibold text-ink"
                >
                  Non
                </button>
                <button
                  onClick={supprimerDossier}
                  disabled={deleting}
                  className="rounded-full bg-red-600 px-5 py-2.5 text-sm font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                >
                  {deleting ? "Suppression…" : "Oui, supprimer"}
                </button>
              </div>
            </div>
          </div>
        ))}

      {/* Confirmation reconnaissance "ancien adhérent" (bascule des 30 €) */}
      {reconOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4">
          <div className="w-full max-w-md rounded-[1.5rem] bg-white p-6 text-center">
            <h2 className="font-display text-xl font-extrabold uppercase text-ink">
              {a.nouveau_membre
                ? "Reconnaître comme ancien adhérent ?"
                : "Traiter comme nouveau membre ?"}
            </h2>
            <p className="mt-3 text-sm text-smoke">
              {a.nouveau_membre ? (
                <>
                  Les <strong>{euro(TARIFS.adhesion)}</strong> d&apos;adhésion
                  seront <strong>retirés</strong> pour{" "}
                  <strong>
                    {formaterPrenom(a.prenom)} {formaterNom(a.nom)}
                  </strong>
                  .
                </>
              ) : (
                <>
                  Les <strong>{euro(TARIFS.adhesion)}</strong> d&apos;adhésion
                  seront <strong>rétablis</strong> pour{" "}
                  <strong>
                    {formaterPrenom(a.prenom)} {formaterNom(a.nom)}
                  </strong>
                  .
                </>
              )}
            </p>
            <p className="mt-3 text-sm">
              Montant du dossier :{" "}
              <strong className="text-ink">{euro(a.montant_total)}</strong> →{" "}
              <strong className="text-orange">{euro(montantApresBascule)}</strong>
            </p>
            <div className="mt-5 flex justify-center gap-3">
              <button
                onClick={() => setReconOpen(false)}
                disabled={reconBusy}
                className="rounded-full border border-line px-5 py-2.5 text-sm font-semibold text-ink"
              >
                Annuler
              </button>
              <button
                onClick={basculerReconnaissance}
                disabled={reconBusy}
                className="rounded-full bg-orange px-5 py-2.5 text-sm font-bold text-white transition-colors hover:brightness-95 disabled:opacity-50"
              >
                {reconBusy ? "…" : "Confirmer"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* [018] Récap du supplément séparé en cours (cas b) + confirmation espèces */}
      {supplement && (
        <div className="mt-6 rounded-2xl border border-orange/40 bg-orange-50/50 p-5">
          <h3 className="font-display text-base font-extrabold uppercase text-ink">Supplément changement de formule</h3>
          <dl className="mt-3 space-y-1 text-sm">
            <div className="flex justify-between gap-3"><dt className="text-smoke">Cotisation</dt><dd className="font-semibold text-ink">{euro(Number(a.montant_total || 0))}</dd></div>
            <div className="flex justify-between gap-3">
              <dt className="text-smoke">Supplément changement de formule</dt>
              <dd className="font-semibold text-ink">{euro(supplement.montantEuros)} <span className="text-xs font-normal text-orange">({supplement.statut === "especes_attente" ? "espèces en attente" : supplement.statut === "carte_attente" ? "à régler par carte" : "à régler par l'adhérent"})</span></dd>
            </div>
            <div className="flex justify-between gap-3 border-t border-line pt-1"><dt className="font-semibold text-ink">Total</dt><dd className="font-bold text-ink">{euro(Number(a.montant_total || 0) + supplement.montantEuros)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-smoke">Reste dû (supplément)</dt><dd className="font-bold text-red-700">{euro(supplement.reste)}</dd></div>
          </dl>
          {/* [020] Encaissement espèces du supplément (une ou plusieurs fois). */}
          {supplement.statut === "especes_attente" && (
            <EncaissementEspeces
              adherentId={id}
              changementId={supplement.changementId}
              du={supplement.montantEuros}
              encaisse={supplement.dejaEncaisse}
              reste={supplement.reste}
              versements={supplement.versements ?? []}
              onChange={() => { load(); chargerChangements(); chargerEncaissement(); }}
              showToast={showToast}
            />
          )}
        </div>
      )}

      {/* [018] Historique des changements de formule */}
      {changements.length > 0 && (
        <div className="mt-6 rounded-2xl border border-line bg-white p-5">
          <h3 className="font-display text-base font-extrabold uppercase text-ink">Changements de formule</h3>
          <ul className="mt-3 space-y-2 text-sm">
            {changements.map((c) => {
              const montant = (c.montant_cents ?? 0) / 100;
              const sens = montant > 0 ? `+${euro(montant)}` : montant < 0 ? `−${euro(Math.abs(montant))}` : "—";
              return (
                <li key={c.id} className="rounded-xl border border-line/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">
                      {labelFormuleCle((c.ancienne_formule as FormuleCle) ?? null)} → {labelFormuleCle((c.nouvelle_formule as FormuleCle) ?? null)}
                    </span>
                    <span className="text-xs text-smoke">{formatDateFr(c.created_at)}</span>
                  </div>
                  <p className="mt-1 text-xs text-smoke">
                    {sens}{c.mode_reglement ? ` · ${c.mode_reglement}` : ""} · {c.statut}
                    {c.signature_requise ? ` · fiche ${c.signe_at ? "signée" : "à signer"}` : ""}
                    {c.source ? ` · ${c.source}` : ""}
                    {c.motif ? ` · ${c.motif}` : ""}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* [021] Historique des décalages d'échéances (admin seulement). */}
      {decalages.length > 0 && (
        <div className="mt-6 rounded-2xl border border-line bg-white p-5">
          <h3 className="font-display text-base font-extrabold uppercase text-ink">Décalages d&apos;échéances</h3>
          <ul className="mt-3 space-y-2 text-sm">
            {decalages.map((d) => {
              const fr = (iso: string) => (iso ? formatDateFr(iso) : "—");
              const mapN = new Map(d.avant.map((e) => [e.numero, e.date]));
              return (
                <li key={d.id} className="rounded-xl border border-line/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">Report d&apos;échéances</span>
                    <span className="text-xs text-smoke">{formatDateFr(d.created_at.slice(0, 10))}</span>
                  </div>
                  <ul className="mt-1 space-y-0.5 text-xs text-smoke">
                    {d.apres.map((e) => {
                      const ancienne = mapN.get(e.numero);
                      return (
                        <li key={e.numero}>
                          Prélèvement {e.numero} · {euro(e.montant)} : {ancienne ? <><span className="line-through">{fr(ancienne)}</span> → </> : null}<strong className="text-ink">{fr(e.date)}</strong>
                        </li>
                      );
                    })}
                  </ul>
                  {d.motif ? <p className="mt-1 text-xs text-smoke">Motif : {d.motif}</p> : null}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Envoi d'un mail individuel */}
      {mailOpen && (
        <EnvoiMailModal
          cible={{
            type: "natif",
            id: a.id,
            prenom: a.prenom,
            nom: a.nom,
            email: a.email,
            vars: {
              prenom: a.prenom,
              nom: a.nom,
              formule: formuleLabel(a.package, a.option_prepa_physique),
              montant: a.montant_total,
              saison: a.saison,
            },
          }}
          onClose={() => setMailOpen(false)}
          onSent={() => showToast("Mail envoyé ✓")}
        />
      )}

      {/* Gérer le paiement (remboursement / fin d'inscription) */}
      {gererOpen && (
        <GererPaiementModal
          adherent={a}
          paiements={paiements}
          onClose={() => setGererOpen(false)}
          onDone={(msg) => {
            setGererOpen(false);
            load();
            chargerDecalages();
            showToast(msg);
          }}
        />
      )}

      {/* [018] Gérer la formule (activation immédiate) */}
      {gererFormule && (
        <GererFormuleModal
          adherent={a}
          onClose={() => setGererFormule(false)}
          onDone={(msg) => {
            setGererFormule(false);
            load();
            chargerChangements();
            showToast(msg);
          }}
        />
      )}

      {/* Fin d'inscription (sans mouvement d'argent) */}
      {finOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4">
          <div className="w-full max-w-md rounded-[1.5rem] bg-white p-6 text-center">
            <h2 className="font-display text-xl font-extrabold uppercase text-ink">
              Fin d&apos;inscription ?
            </h2>
            <p className="mt-3 text-sm text-smoke">
              Le dossier de <strong>{formaterPrenom(a.prenom)} {formaterNom(a.nom)}</strong> sera fermé : il
              sort des effectifs actifs et des relances, et les échéances à venir
              sont stoppées. <strong>Aucun remboursement</strong> n&apos;est
              déclenché (pour rembourser, utilise « Gérer le paiement »).
            </p>
            <div className="mt-5 flex justify-center gap-3">
              <button
                onClick={() => setFinOpen(false)}
                disabled={finishing}
                className="rounded-full border border-line px-5 py-2.5 text-sm font-semibold text-ink"
              >
                Retour
              </button>
              <button
                onClick={finInscription}
                disabled={finishing}
                className="rounded-full bg-red-600 px-5 py-2.5 text-sm font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
              >
                {finishing ? "…" : "Confirmer la fin d'inscription"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 rounded-xl bg-ink px-5 py-3 text-sm font-bold text-white shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}

function PaiementsCard({
  adherent,
  paiements,
  changements,
  relancing,
  onRelance,
  relancePaiementBusy,
  onRelancerPaiement,
}: {
  adherent: Adherent;
  paiements: Paiement[];
  changements: ChangementLigne[];
  relancing: boolean;
  onRelance: () => void;
  relancePaiementBusy: boolean;
  onRelancerPaiement: () => void;
}) {
  // [025] Historique des ENCAISSEMENTS (une ligne par paiement, libellé dérivé) —
  // source unique, triée par date. Le supplément apparaît avec sa vraie date.
  const historique = construireHistoriquePaiements({
    paiements,
    changements,
    nbEcheances: adherent.nb_echeances || 1,
    formuleActuelle: formuleCle(adherent.package, adherent.option_prepa_physique),
  });
  const dateHisto = (iso: string | null) => (iso ? new Intl.DateTimeFormat("fr-FR").format(new Date(iso)) : "—");
  // Dossier « à finaliser » (SOURCE UNIQUE statutTrombi) : cible de la relance
  // manuelle. Couvre la carte non finalisée ET le dossier sans mode de paiement
  // choisi (créé par l'admin). Espèces / payés / échecs / engagés → exclus.
  const carteEnAttente = estPaiementAFinaliser(adherent);
  const sansMode = !adherent.mode_paiement;
  // Encaissé NET = payé − remboursé (carte + espèces), depuis les paiements.
  const collectees = paiements.filter(
    (p) => p.statut === "paye" || p.statut === "rembourse",
  );
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const paye = r2(collectees.reduce((s, p) => s + Number(p.montant || 0), 0));
  const rembourse = r2(
    collectees.reduce((s, p) => s + Number(p.montant_rembourse || 0), 0),
  );
  const encaisse = r2(paye - rembourse);
  const echec = adherent.statut_paiement === "echec_paiement";
  const echeances = paiements.filter((p) => p.numero_echeance != null);
  // [025] Un versement ESPÈCES de la cotisation (numéro null, sans carte, payé,
  // non rattaché à un supplément) n'est PAS une adhésion : on l'exclut de l'agrégat
  // « adhésion incluse dans la n°1 » (il est déjà compté dans Payé/Encaissé).
  const estVersementCotisationEspeces = (p: Paiement) =>
    p.numero_echeance == null && !p.stripe_payment_intent_id && p.statut === "paye" && (p.changement_id ?? null) === null;
  const supplements = paiements.filter((p) => p.numero_echeance == null && !estVersementCotisationEspeces(p));
  // ANCIENS dossiers (adhésion débitée à part, ligne numero=null) : on agrège ce
  // supplément sur la n°1 pour l'affichage (montants en base inchangés).
  const supplementImmediat = supplements.reduce(
    (s, p) => s + Number(p.montant || 0),
    0,
  );
  // Montant d'adhésion du dossier (déterministe). Sert à la NOTE "dont X€
  // d'adhésion incluse" : pour les NOUVEAUX dossiers, l'adhésion est déjà fondue
  // dans le montant de la n°1 (pas de ligne null), donc on l'affiche depuis ici.
  const adhesionDossier = adherent.nouveau_membre ? TARIFS.adhesion : 0;

  return (
    <div className="rounded-[1.5rem] border border-line bg-white p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-display text-lg font-extrabold uppercase text-ink">
          Paiements
        </h3>
        <span className="text-sm font-semibold text-smoke">
          {/* [025] En-tête N-agnostique : « Carte — N fois » dérivé de nb_echeances
              (mis à jour après une réduction), jamais figé sur le code mode. */}
          {adherent.mode_paiement === "especes"
            ? "Espèces"
            : adherent.nb_echeances > 1
              ? `Carte — ${adherent.nb_echeances} fois`
              : adherent.mode_paiement
                ? (MODE_LABEL[adherent.mode_paiement] ?? adherent.mode_paiement)
                : "—"}
        </span>
      </div>

      {echec && (
        <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4">
          <p className="text-sm font-bold text-red-700">
            ⚠️ Échec, {libelleEchecAdmin(adherent.derniere_erreur_code)}
          </p>
          {adherent.derniere_erreur_stripe && (
            <p className="mt-1 text-xs text-red-700">
              {adherent.derniere_erreur_stripe}
            </p>
          )}
          {familleEchec(adherent.derniere_erreur_code) === "carte_morte" ? (
            <p className="mt-3 text-xs font-semibold text-red-700">
              Carte invalide : retenter sur la même carte échouera. L&apos;adhérent
              doit régulariser lui-même avec une nouvelle carte depuis son espace.
            </p>
          ) : (
            <button
              onClick={onRelance}
              disabled={relancing}
              className="mt-3 rounded-full bg-red-600 px-4 py-1.5 text-xs font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
            >
              {relancing ? "Prélèvement…" : "Retenter le prélèvement"}
            </button>
          )}
        </div>
      )}

      {carteEnAttente && (
        <div className="mt-4 rounded-xl border border-line bg-paper-2 p-4">
          <p className="text-sm font-bold text-ink">
            {sansMode ? "Paiement à finaliser" : "Paiement carte non finalisé"}
          </p>
          <p className="mt-1 text-xs text-smoke">
            {sansMode
              ? "L'adhérent n'a pas encore choisi de mode de paiement. On peut lui renvoyer le lien pour finaliser."
              : "L'adhérent a choisi la carte mais n'a pas réglé en ligne. On peut lui renvoyer le lien de paiement."}
          </p>
          <button
            onClick={onRelancerPaiement}
            disabled={relancePaiementBusy}
            className="mt-3 rounded-full bg-ink px-4 py-1.5 text-xs font-bold text-white transition-colors hover:bg-ink/90 disabled:opacity-50"
          >
            {relancePaiementBusy ? "Envoi…" : "Relancer le paiement"}
          </button>
          {adherent.relance_paiement_manuelle_at && (
            <p className="mt-2 text-xs text-smoke">
              Dernière relance : {formatDateFr(adherent.relance_paiement_manuelle_at)}
            </p>
          )}
        </div>
      )}

      <div className="mt-4 grid grid-cols-3 gap-3 text-center">
        <Stat label="Payé" value={euro(paye)} />
        <Stat label="Remboursé" value={euro(rembourse)} />
        <Stat label="Encaissé" value={euro(encaisse)} accent />
      </div>

      {/* [025] Historique des encaissements : une ligne par paiement, triée par
          date, libellé dérivé (cotisation / échéance k/N / versement espèces /
          supplément : ajout de … / remboursement). */}
      {historique.length > 0 && (
        <div className="mt-5">
          <h4 className="text-xs font-bold uppercase tracking-wide text-smoke">Historique des encaissements</h4>
          <ul className="mt-2 divide-y divide-line rounded-xl border border-line">
            {historique.map((h, i) => (
              <li key={i} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0">
                  <span className={`font-semibold ${h.remboursement ? "text-red-700" : "text-ink"}`}>{h.libelle}</span>
                  <span className="block text-xs text-smoke">{dateHisto(h.date)} · {libelleMode(h.mode)}</span>
                </span>
                <span className={`shrink-0 font-semibold ${h.remboursement ? "text-red-700" : "text-ink"}`}>{euro(h.montantEuros)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {echeances.length > 0 ? (
        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-wide text-smoke">
                <th className="py-2 pr-3 font-bold">N°</th>
                <th className="py-2 pr-3 font-bold">Date prévue</th>
                <th className="py-2 pr-3 font-bold">Montant</th>
                <th className="py-2 font-bold">Statut</th>
              </tr>
            </thead>
            <tbody>
              {echeances.map((p) => (
                <tr
                  key={p.id}
                  className={`border-b border-line last:border-0 ${
                    p.statut === "annule" ? "opacity-50" : ""
                  }`}
                >
                  <td className="py-2 pr-3 font-semibold text-ink">
                    {p.numero_echeance}
                  </td>
                  <td className="py-2 pr-3 text-smoke">
                    {p.date_prevue ? formatDateFr(p.date_prevue) : "—"}
                  </td>
                  <td className="py-2 pr-3 font-semibold text-ink">
                    {euro(
                      Number(p.montant || 0) +
                        (p.numero_echeance === 1 ? supplementImmediat : 0),
                    )}
                  </td>
                  <td className="py-2">
                    <EcheanceStatut p={p} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {(supplementImmediat > 0 || adhesionDossier > 0) && (
            <p className="mt-2 text-xs text-smoke">
              + Adhésion {euro(supplementImmediat > 0 ? supplementImmediat : adhesionDossier)} incluse
              dans la 1ère échéance (prélevée à l&apos;inscription, non fractionnée).
            </p>
          )}
        </div>
      ) : (
        <p className="mt-5 text-sm text-smoke">
          Aucune échéance enregistrée (paiement en espèces ou non démarré).
        </p>
      )}
    </div>
  );
}

function RemboursementsCard({
  remboursements,
}: {
  remboursements: RemboursementLigne[];
}) {
  return (
    <div className="rounded-[1.5rem] border border-line bg-white p-6">
      <h3 className="font-display text-lg font-extrabold uppercase text-ink">
        Remboursements
      </h3>
      <ul className="mt-3 divide-y divide-line">
        {remboursements.map((r) => (
          <li
            key={r.id}
            className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
          >
            <span className="flex items-center gap-2">
              <span className="font-semibold text-ink">
                {euro(Number(r.montant_effectif || 0))}
              </span>
              <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[0.65rem] font-bold uppercase tracking-wide text-smoke">
                {r.canal === "especes" ? "Espèces" : "Carte"}
              </span>
              {r.ferme_inscription && (
                <span className="rounded-full bg-ink/10 px-2 py-0.5 text-[0.65rem] font-bold uppercase tracking-wide text-ink">
                  Fin d&apos;inscription
                </span>
              )}
            </span>
            <span className="text-smoke">
              {new Date(r.created_at).toLocaleDateString("fr-FR")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Stat({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div className="rounded-xl border border-line bg-paper-2 p-3">
      <p className="text-[0.65rem] font-bold uppercase tracking-wide text-smoke">
        {label}
      </p>
      <p
        className={`font-display mt-1 text-lg font-black ${
          accent ? "text-orange" : "text-ink"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function EcheanceStatut({ p }: { p: Paiement }) {
  if (p.statut === "paye")
    return (
      <span className="font-semibold text-green-600">
        ✅ Payé{p.date_paiement ? ` le ${formatDateFr(p.date_paiement.slice(0, 10))}` : ""}
      </span>
    );
  if (p.statut === "echec")
    return <span className="font-semibold text-red-600">❌ Échec</span>;
  if (p.statut === "annule")
    return (
      <span className="font-semibold text-smoke">
        ⊘ Annulée{p.date_prevue ? ` — était prévue le ${formatDateFr(p.date_prevue)}` : ""}
      </span>
    );
  return (
    <span className="font-semibold text-orange">
      ⏳ Prévu{p.date_prevue ? ` le ${formatDateFr(p.date_prevue)}` : ""}
    </span>
  );
}

function FamilleCard({
  membres,
  currentId,
}: {
  membres: MembreFoyer[];
  currentId: string;
}) {
  // Replié par défaut au-delà de 4 membres pour ne pas dominer la page.
  const [open, setOpen] = useState(membres.length <= 4);
  // Pas de titulaire / pas de foyer → endpoint renvoie [] → on n'affiche rien.
  if (membres.length === 0) return null;

  return (
    <div className="rounded-[1.5rem] border border-line bg-white p-5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-3"
      >
        <h3 className="font-display text-base font-extrabold uppercase text-ink">
          Foyer{" "}
          <span className="text-sm font-semibold text-smoke">
            · {membres.length} dossier{membres.length > 1 ? "s" : ""}
          </span>
        </h3>
        <svg
          className={`h-4 w-4 shrink-0 text-smoke transition-transform ${open ? "rotate-180" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div className="mt-3 space-y-2">
          {membres.map((m) => {
            const current = m.id === currentId;
            const lien = m.lien_parente ? LIEN_LABEL_COURT[m.lien_parente] : "—";
            const cat = m.type_adherent === "jeune" ? "Jeune" : "Adulte";
            const inner = (
              <div
                className={`h-full rounded-xl border p-2.5 transition-colors ${
                  current
                    ? "border-orange/40 bg-orange-50"
                    : "border-line hover:border-orange/40"
                }`}
              >
                <p className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                  <span className="truncate">
                    {formaterPrenom(m.prenom)} {formaterNom(m.nom)}
                  </span>
                  {current && (
                    <span className="shrink-0 rounded-full bg-orange px-1.5 py-0.5 text-[0.5rem] font-bold uppercase tracking-wide text-white">
                      Ce dossier
                    </span>
                  )}
                  {m.compte_separe && (
                    <span className="shrink-0 rounded-full bg-ink/10 px-1.5 py-0.5 text-[0.5rem] font-bold uppercase tracking-wide text-ink">
                      Compte séparé
                    </span>
                  )}
                </p>
                <p className="mt-0.5 text-xs text-smoke">
                  {lien} · {cat}
                </p>
                <div className="mt-1.5">
                  <StatutBadge statut={m.statut_paiement} />
                </div>
              </div>
            );
            return current ? (
              <div key={m.id}>{inner}</div>
            ) : (
              <Link key={m.id} href={`/admin/adherents/${m.id}`} className="block">
                {inner}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DocsBadge({ statut }: { statut: DossierStatut }) {
  const map = {
    valide: { cls: "bg-green-100 text-green-700", label: "Dossier validé ✓" },
    presque: { cls: "bg-orange-50 text-orange", label: "Presque complet ⚠️" },
    incomplet: { cls: "bg-red-100 text-red-700", label: "Incomplet ⏳" },
  }[statut];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold ${map.cls}`}
    >
      {map.label}
    </span>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-bold uppercase tracking-wide text-smoke">
        {label}
      </dt>
      <dd className="mt-1 font-medium text-ink [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

function EditableInfo({
  label,
  editing,
  value,
  display,
  onChange,
  hint,
  error,
}: {
  label: string;
  editing: boolean;
  value: string;
  display: string;
  onChange: (v: string) => void;
  hint?: string;
  error?: string;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-bold uppercase tracking-wide text-smoke">
        {label}
      </dt>
      {editing ? (
        <>
          <input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className={`focus-ring mt-1 w-full rounded-lg border bg-paper-2 px-3 py-1.5 text-sm outline-none focus:border-orange ${error ? "border-red-400" : "border-line"}`}
          />
          {error ? (
            <span className="mt-1 block text-xs font-semibold text-red-600">{error}</span>
          ) : (
            hint && <span className="mt-1 block text-xs text-smoke">{hint}</span>
          )}
        </>
      ) : (
        <dd className="mt-1 font-medium text-ink [overflow-wrap:anywhere]">{display}</dd>
      )}
    </div>
  );
}

// [028] Bloc « Présences » de la fiche : nombre de séances sur la saison + dernière
// venue + « Voir le détail » (ouvre le MÊME bilan que l'Historique, aucune logique
// dupliquée). Chargement du bilan (admin) sur la saison en cours.
function BlocPresences({ adherentId }: { adherentId: string }) {
  const [resume, setResume] = useState<{ total: number; derniereVenue: string | null } | null>(null);
  const [ouvert, setOuvert] = useState(false);
  useEffect(() => {
    fetch(`/api/admin/presence/bilan?dossier=${adherentId}`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { if (d.bilan) setResume({ total: d.bilan.total, derniereVenue: d.bilan.derniereVenue }); })
      .catch(() => {});
  }, [adherentId]);

  return (
    <div className="rounded-[1.5rem] border border-line bg-white p-5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-bold uppercase tracking-wide text-smoke">Présences</h3>
        <button onClick={() => setOuvert(true)} className="text-xs font-bold text-orange hover:underline">Voir le détail →</button>
      </div>
      {resume ? (
        <p className="mt-2 text-sm text-ink">
          <strong>{resume.total}</strong> séance{resume.total > 1 ? "s" : ""} cette saison
          {resume.derniereVenue ? <> · dernière venue le {new Intl.DateTimeFormat("fr-FR").format(new Date(resume.derniereVenue))}</> : " · aucune venue"}
        </p>
      ) : (
        <p className="mt-2 text-sm text-smoke">Chargement…</p>
      )}
      {ouvert && (
        <BilanPresenceModal cible={{ dossierId: adherentId }} coach={false} onClose={() => setOuvert(false)} />
      )}
    </div>
  );
}
