"use client";

import { useCallback, useEffect, useState } from "react";
import { adminAuthHeaders } from "@/lib/admin-auth";
import { euro } from "@/lib/pricing";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import type { Adherent } from "@/lib/types";

type Etat = { eligible: boolean; resteDuCents: number; cashDejaCents: number; carteEnSuspens: boolean; modePaiement: string | null };
const centsToStr = (c: number) => (c / 100).toFixed(2).replace(".", ",");
const parseCents = (s: string) => Math.round((parseFloat(s.replace(",", ".")) || 0) * 100);

// [026] Encaisser des espèces sur un dossier « paiement à finaliser » (carte choisie
// ou aucun mode — rien encaissé) ou un dossier espèces. Montant (reste pré-rempli,
// plafonné serveur) + note ; si partiel, choix du reste (espèces / carte). Le serveur
// invalide d'abord tout paiement carte en suspens (anti double-paiement).
export function EncaisserEspecesModal({
  adherent,
  onClose,
  onDone,
}: {
  adherent: Adherent;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [etat, setEtat] = useState<Etat | null>(null);
  const [chargeErr, setChargeErr] = useState("");
  const [montantStr, setMontantStr] = useState("");
  const [note, setNote] = useState("");
  const [resteEnCarte, setResteEnCarte] = useState(false); // défaut : reste en espèces
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const charger = useCallback(() => {
    fetch(`/api/admin/adherents/${adherent.id}/encaisser-especes-finaliser`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || "Erreur."); return d as Etat; })
      .then((d) => { setEtat(d); setMontantStr(centsToStr(d.resteDuCents)); })
      .catch((e) => setChargeErr(e instanceof Error ? e.message : "Erreur de chargement."));
  }, [adherent.id]);
  useEffect(() => charger(), [charger]);

  const reste = etat?.resteDuCents ?? 0;
  const cashCents = parseCents(montantStr);
  const cashInvalide = montantStr.trim() !== "" && (cashCents <= 0 || cashCents > reste);
  const solde = cashCents >= reste && reste > 0;
  const partiel = cashCents > 0 && cashCents < reste;
  const resteApres = Math.max(0, reste - cashCents);
  const peut = !!etat?.eligible && cashCents > 0 && cashCents <= reste;

  async function confirmer() {
    if (!etat) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/adherents/${adherent.id}/encaisser-especes-finaliser`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...adminAuthHeaders() },
        body: JSON.stringify({ versementId: crypto.randomUUID(), montant: cashCents / 100, tout: solde, note: note.trim() || undefined, resteEnCarte: partiel && resteEnCarte }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok && d.ok) {
        if (d.dejaTraite) onDone("Encaissement déjà enregistré (aucun doublon).");
        else if (d.solde) onDone(`${euro(cashCents / 100)} encaissés · dossier soldé.`);
        else if (d.resteMode === "carte") onDone(`${euro(cashCents / 100)} encaissés · reste ${euro(resteApres)} à régler par carte (espace adhérent).`);
        else onDone(`${euro(cashCents / 100)} encaissés · reste ${euro(resteApres)} en espèces.`);
      } else {
        setConfirmOpen(false);
        setError(d.error || "Encaissement impossible.");
      }
    } catch { setConfirmOpen(false); setError("Erreur réseau."); }
    finally { setSending(false); }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-ink/40 p-4" role="dialog" aria-modal="true">
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-[1.5rem] bg-white p-6">
        <div className="flex items-start justify-between gap-4">
          <h2 className="font-display text-xl font-extrabold uppercase text-ink">Encaisser des espèces</h2>
          <button onClick={onClose} className="shrink-0 text-2xl leading-none text-smoke hover:text-ink" aria-label="Fermer">×</button>
        </div>
        <p className="mt-1 text-sm text-smoke">{adherent.prenom} {adherent.nom}</p>

        {chargeErr ? (
          <p className="mt-4 rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{chargeErr}</p>
        ) : !etat ? (
          <p className="mt-6 text-sm text-smoke">Chargement…</p>
        ) : !etat.eligible ? (
          <p className="mt-4 rounded-xl border border-line bg-paper-2 p-3 text-sm text-smoke">Ce dossier est déjà soldé : rien à encaisser.</p>
        ) : (
          <>
            <div className="mt-4 rounded-xl border border-line bg-paper-2 p-3 text-sm">
              Reste dû : <strong className="text-ink">{euro(reste / 100)}</strong>
              {etat.cashDejaCents > 0 && <span className="text-smoke"> · {euro(etat.cashDejaCents / 100)} déjà encaissés</span>}
            </div>
            {etat.carteEnSuspens && (
              <p className="mt-2 text-xs text-smoke">Un paiement carte en attente sera annulé avant l&apos;encaissement (aucun double paiement).</p>
            )}

            <div className="mt-4">
              <span className="mb-1 block text-sm font-semibold text-ink">Montant encaissé</span>
              <div className="flex items-center gap-2">
                <input inputMode="decimal" value={montantStr} onChange={(e) => setMontantStr(e.target.value)} className="focus-ring w-32 rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm outline-none focus:border-orange" />
                <span className="text-sm text-smoke">€</span>
                <button type="button" onClick={() => setMontantStr(centsToStr(reste))} className="rounded-lg border border-line px-2.5 py-1 text-xs font-semibold text-ink hover:border-orange hover:text-orange">Tout ({euro(reste / 100)})</button>
              </div>
              {cashInvalide && <p className="mt-1 text-xs font-semibold text-red-600">Montant entre 0,01 € et {euro(reste / 100)}.</p>}
              <input type="text" maxLength={80} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note interne (facultative)" className="mt-2 w-full rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm outline-none focus:border-orange" />
            </div>

            <div className="mt-3 rounded-xl bg-orange-50 p-3 text-sm text-ink">
              {solde ? (
                <strong className="text-emerald-700">Dossier soldé.</strong>
              ) : partiel ? (
                <>Reste <strong>{euro(resteApres)}</strong> après ce versement.</>
              ) : (
                <span className="text-smoke">Saisissez un montant.</span>
              )}
            </div>

            {/* Choix du reste (seulement si partiel) */}
            {partiel && (
              <div className="mt-3 space-y-2 text-sm">
                <p className="font-semibold text-ink">Le reste sera réglé :</p>
                <label className="flex items-start gap-2">
                  <input type="radio" checked={!resteEnCarte} onChange={() => setResteEnCarte(false)} className="mt-0.5 accent-orange" />
                  <span>En espèces <span className="text-smoke">(le dossier passe en espèces, en attente)</span></span>
                </label>
                <label className="flex items-start gap-2">
                  <input type="radio" checked={resteEnCarte} onChange={() => setResteEnCarte(true)} className="mt-0.5 accent-orange" />
                  <span>Par carte <span className="text-smoke">(l&apos;adhérent règle le reste depuis son espace, 1 ou plusieurs fois)</span></span>
                </label>
              </div>
            )}

            {error && <p className="mt-3 text-sm font-semibold text-red-600">{error}</p>}
            <div className="mt-5 flex items-center justify-end gap-3">
              <button onClick={onClose} className="text-sm font-semibold text-smoke hover:text-ink">Annuler</button>
              <button onClick={() => { setError(""); setConfirmOpen(true); }} disabled={!peut} className="rounded-full bg-orange px-5 py-2.5 text-sm font-bold text-white hover:brightness-95 disabled:opacity-40">Continuer</button>
            </div>
          </>
        )}
      </div>

      {confirmOpen && etat && (
        <ConfirmDialog
          title="Confirmer l'encaissement"
          message={
            <div className="space-y-1 text-left text-sm">
              <p><strong>{euro(cashCents / 100)}</strong> encaissés en espèces.</p>
              {solde ? (
                <p>Dossier <strong>soldé</strong>.</p>
              ) : resteEnCarte ? (
                <p>Reste <strong>{euro(resteApres)}</strong> à régler par carte depuis l&apos;espace adhérent.</p>
              ) : (
                <p>Reste <strong>{euro(resteApres)}</strong> en espèces (dossier en espèces, en attente).</p>
              )}
              {etat.carteEnSuspens && <p className="text-smoke">Le paiement carte en attente sera annulé.</p>}
            </div>
          }
          confirmLabel={sending ? "Traitement…" : "Confirmer"}
          busy={sending}
          onConfirm={confirmer}
          onCancel={() => !sending && setConfirmOpen(false)}
        />
      )}
    </div>
  );
}
