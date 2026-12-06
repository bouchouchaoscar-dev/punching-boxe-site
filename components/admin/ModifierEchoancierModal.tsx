"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { adminAuthHeaders } from "@/lib/admin-auth";
import { euro } from "@/lib/pricing";
import { DatePicker } from "@/components/ui/DatePicker";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { modeRepartir, modeReduire, ecartCents, maxEcheances, type LigneEcheancier } from "@/lib/echeancier-mixte";
import type { Adherent } from "@/lib/types";

type RestanteUI = { id: string; numero: number; montantCents: number; date: string; statut: string; modifiable: boolean };
type Etat = { eligible: boolean; enVol: number; resteDuCents: number; minCents: number; restantes: RestanteUI[] };
type Mode = "repartir" | "reduire" | "personnalise";

const dateFr = (iso: string) => { if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "—"; const [y, m, d] = iso.split("-"); return `${d}/${m}/${y}`; };
const centsToStr = (c: number) => (c / 100).toFixed(2).replace(".", ",");
const parseCents = (s: string) => Math.round((parseFloat(s.replace(",", ".")) || 0) * 100);

// [025] Écran UNIQUE « Modifier l'échéancier » : encaissement espèces sur un dossier
// carte + recalcul de l'échéancier restant (répartir / réduire / personnaliser).
// L'aperçu client réutilise les helpers purs ; le serveur recalcule et a le dernier mot.
export function ModifierEchoancierModal({
  adherent,
  directEncaissement = false,
  onClose,
  onDone,
}: {
  adherent: Adherent;
  directEncaissement?: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [etat, setEtat] = useState<Etat | null>(null);
  const [chargeErr, setChargeErr] = useState("");
  const [montantStr, setMontantStr] = useState("");
  const [note, setNote] = useState("");
  const [motif, setMotif] = useState("");
  const [mode, setMode] = useState<Mode>("repartir");
  const [k, setK] = useState(1);
  const [perso, setPerso] = useState<{ montantStr: string; date: string }[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const charger = useCallback(() => {
    fetch(`/api/admin/adherents/${adherent.id}/modifier-echeancier`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || "Erreur."); return d as Etat; })
      .then((d) => {
        setEtat(d);
        setMontantStr(directEncaissement ? centsToStr(d.resteDuCents) : "");
        const modifiables = d.restantes.filter((e) => e.modifiable);
        setK(modifiables.length);
        setPerso(modifiables.map((e) => ({ montantStr: centsToStr(e.montantCents), date: e.date })));
      })
      .catch((e) => setChargeErr(e instanceof Error ? e.message : "Erreur de chargement."));
  }, [adherent.id, directEncaissement]);
  useEffect(() => charger(), [charger]);

  const modifiables = useMemo(() => (etat?.restantes.filter((e) => e.modifiable) ?? []), [etat]);
  const base = useMemo(() => modifiables.map((e) => ({ id: e.id, numero: e.numero, date: e.date })), [modifiables]);
  const reste = etat?.resteDuCents ?? 0;
  const min = etat?.minCents ?? 50;
  const cashCents = Math.min(parseCents(montantStr), reste);
  const cashInvalide = montantStr.trim() !== "" && (parseCents(montantStr) < 0 || parseCents(montantStr) > reste);
  const newTotal = Math.max(0, reste - cashCents);

  // Aperçu (helpers purs, identiques au serveur).
  const apercu = useMemo(() => {
    if (mode === "repartir") {
      const r = modeRepartir(base, newTotal, min);
      return { lignes: r.lignes, annule: [] as string[], sousMinimum: r.sousMinimum, ecart: 0 };
    }
    if (mode === "reduire") {
      const r = modeReduire(base, k, newTotal);
      return { lignes: r.lignes, annule: r.annuleIds, sousMinimum: r.lignes.some((l) => l.montantCents > 0 && l.montantCents < min), ecart: 0 };
    }
    const lignes: LigneEcheancier[] = perso.map((p, i) => ({ id: modifiables[i]?.id ?? null, numero: i + 1, montantCents: parseCents(p.montantStr), date: p.date }));
    return { lignes, annule: [], sousMinimum: lignes.some((l) => l.montantCents > 0 && l.montantCents < min), ecart: ecartCents(lignes, newTotal) };
  }, [mode, base, newTotal, min, k, perso, modifiables]);

  const maxK = maxEcheances(newTotal, min);
  const persoValide = mode !== "personnalise" || (newTotal === 0 ? perso.length === 0 : apercu.ecart === 0 && apercu.lignes.every((l) => l.montantCents >= min) && apercu.lignes.every((l) => /^\d{4}-\d{2}-\d{2}$/.test(l.date)));
  const peutContinuer = !!etat?.eligible && !cashInvalide && !(mode === "repartir" && apercu.sousMinimum) && persoValide;

  function ouvrirConfirm() {
    setError("");
    if (mode === "repartir" && apercu.sousMinimum) { setError("Des échéances passeraient sous le minimum. Choisissez « Réduire les échéances »."); return; }
    if (!persoValide) { setError("Ajustez les montants : la somme doit être égale au reste dû."); return; }
    setConfirmOpen(true);
  }

  async function confirmer() {
    if (!etat) return;
    setSending(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/adherents/${adherent.id}/modifier-echeancier`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...adminAuthHeaders() },
        body: JSON.stringify({
          actionId: crypto.randomUUID(),
          montantEspecesEuros: cashCents / 100,
          note: note.trim() || undefined,
          motif: motif.trim() || undefined,
          mode,
          kGardees: mode === "reduire" ? k : undefined,
          personnalise: mode === "personnalise" ? perso.map((p) => ({ montantCents: parseCents(p.montantStr), date: p.date })) : undefined,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok && d.ok) {
        if (d.dejaTraite) onDone("Opération déjà enregistrée (aucun doublon).");
        else if (d.solde) onDone(`${cashCents > 0 ? `${euro(cashCents / 100)} encaissés · ` : ""}dossier soldé, aucun prélèvement restant.`);
        else onDone(`${cashCents > 0 ? `${euro(cashCents / 100)} encaissés · ` : ""}échéancier mis à jour (${d.calendrier.length} échéance(s)).`);
      } else {
        setConfirmOpen(false);
        if (d.proposeReduire) { setMode("reduire"); setK(Math.min(k, d.maxEcheances || 1)); setError("Trop d'échéances pour ce reste : passez en « Réduire les échéances »."); }
        else setError(d.error || "Échec de l'opération.");
      }
    } catch { setConfirmOpen(false); setError("Erreur réseau."); }
    finally { setSending(false); }
  }

  const setPersoRow = (i: number, patch: Partial<{ montantStr: string; date: string }>) =>
    setPerso((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-ink/40 p-4" role="dialog" aria-modal="true">
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-[1.5rem] bg-white p-6">
        <div className="flex items-start justify-between gap-4">
          <h2 className="font-display text-xl font-extrabold uppercase text-ink">Modifier l&apos;échéancier</h2>
          <button onClick={onClose} className="shrink-0 text-2xl leading-none text-smoke hover:text-ink" aria-label="Fermer">×</button>
        </div>
        <p className="mt-1 text-sm text-smoke">{adherent.prenom} {adherent.nom}</p>

        {chargeErr ? (
          <p className="mt-4 rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{chargeErr}</p>
        ) : !etat ? (
          <p className="mt-6 text-sm text-smoke">Chargement…</p>
        ) : !etat.eligible ? (
          <p className="mt-4 rounded-xl border border-line bg-paper-2 p-3 text-sm text-smoke">
            {etat.enVol > 0
              ? "Un prélèvement est en cours : réessayez dans quelques minutes."
              : "Aucune échéance carte non encaissée à modifier."}
          </p>
        ) : (
          <>
            <div className="mt-4 rounded-xl border border-line bg-paper-2 p-3 text-sm">
              Reste dû (échéances à venir) : <strong className="text-ink">{euro(reste / 100)}</strong>
            </div>

            {/* Encaissement espèces */}
            <div className="mt-4">
              <span className="mb-1 block text-sm font-semibold text-ink">Encaisser en espèces <span className="font-normal text-smoke">(0 = modifier sans encaisser)</span></span>
              <div className="flex items-center gap-2">
                <input inputMode="decimal" value={montantStr} onChange={(e) => setMontantStr(e.target.value)} placeholder="0,00"
                  className="focus-ring w-32 rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm outline-none focus:border-orange" />
                <span className="text-sm text-smoke">€</span>
                <button type="button" onClick={() => setMontantStr(centsToStr(reste))} className="rounded-lg border border-line px-2.5 py-1 text-xs font-semibold text-ink hover:border-orange hover:text-orange">
                  Tout ({euro(reste / 100)})
                </button>
              </div>
              {cashInvalide && <p className="mt-1 text-xs font-semibold text-red-600">Montant entre 0,01 € et {euro(reste / 100)}.</p>}
              <input type="text" maxLength={80} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note interne (facultative)"
                className="mt-2 w-full rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm outline-none focus:border-orange" />
            </div>

            {/* Reste après espèces */}
            <div className="mt-4 rounded-xl bg-orange-50 p-3 text-sm text-ink">
              {cashCents > 0 && <><strong>{euro(cashCents / 100)}</strong> en espèces · </>}
              {newTotal === 0 ? <strong className="text-emerald-700">Reste 0 € : dossier soldé, aucun prélèvement.</strong> : <>reste <strong>{euro(newTotal / 100)}</strong> à prélever sur la carte.</>}
            </div>

            {/* Modes de recalcul */}
            {newTotal > 0 && (
              <>
                <div className="mt-4 flex flex-wrap gap-2">
                  <ModeBtn active={mode === "repartir"} onClick={() => setMode("repartir")}>Répartir</ModeBtn>
                  <ModeBtn active={mode === "reduire"} onClick={() => setMode("reduire")}>Réduire le nombre</ModeBtn>
                  <ModeBtn active={mode === "personnalise"} onClick={() => setMode("personnalise")}>Personnaliser</ModeBtn>
                </div>

                {mode === "reduire" && (
                  <div className="mt-3 flex items-center gap-2 text-sm">
                    <span className="font-semibold text-ink">Nombre d&apos;échéances conservées</span>
                    <select value={k} onChange={(e) => setK(Number(e.target.value))} className="rounded-xl border border-line px-2 py-2 text-sm">
                      {Array.from({ length: Math.min(modifiables.length, Math.max(1, maxK)) }, (_, i) => i + 1).map((n) => (
                        <option key={n} value={n}>{n}</option>
                      ))}
                    </select>
                  </div>
                )}

                {mode === "repartir" && apercu.sousMinimum && (
                  <p className="mt-2 text-xs font-semibold text-amber-600">
                    Des échéances passeraient sous {euro(min / 100)}.{" "}
                    <button type="button" onClick={() => { setMode("reduire"); setK(Math.max(1, maxK)); }} className="underline">Réduire le nombre</button>
                  </p>
                )}

                {/* Aperçu */}
                <div className="mt-3 space-y-2">
                  {mode === "personnalise"
                    ? perso.map((pr, i) => (
                        <div key={i} className="flex items-center gap-2 rounded-xl border border-line bg-paper-2 p-2.5 text-sm">
                          <input inputMode="decimal" value={pr.montantStr} onChange={(e) => setPersoRow(i, { montantStr: e.target.value })}
                            className="w-24 rounded-lg border border-line px-2 py-1.5 text-sm outline-none focus:border-orange" />
                          <span className="text-smoke">€</span>
                          <div className="w-40"><DatePicker value={pr.date} onChange={(iso) => setPersoRow(i, { date: iso })} /></div>
                          <button type="button" onClick={() => setPerso((rows) => rows.filter((_, j) => j !== i))} className="ml-auto text-xs font-semibold text-red-600 hover:underline">Retirer</button>
                        </div>
                      ))
                    : apercu.lignes.map((l) => (
                        <div key={l.id ?? l.numero} className="flex items-center justify-between rounded-xl border border-line bg-paper-2 p-2.5 text-sm">
                          <span className="text-ink"><strong>{euro(l.montantCents / 100)}</strong> le {dateFr(l.date)}</span>
                        </div>
                      ))}
                  {mode === "personnalise" && (
                    <button type="button" onClick={() => setPerso((rows) => [...rows, { montantStr: "", date: rows[rows.length - 1]?.date ?? "" }])}
                      className="rounded-full border border-line px-3 py-1.5 text-xs font-semibold text-ink hover:border-orange">+ Ajouter une échéance</button>
                  )}
                  {mode === "reduire" && apercu.annule.length > 0 && (
                    <p className="text-xs text-smoke">{apercu.annule.length} échéance(s) supprimée(s).</p>
                  )}
                </div>

                {mode === "personnalise" && newTotal > 0 && apercu.ecart !== 0 && (
                  <p className="mt-2 text-xs font-semibold text-red-600">
                    Écart : {euro(apercu.ecart / 100)} — la somme doit être égale à {euro(newTotal / 100)}.
                  </p>
                )}
              </>
            )}

            {/* Motif interne (facultatif) */}
            <div className="mt-4">
              <input type="text" maxLength={80} value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="Motif interne (facultatif)"
                className="w-full rounded-xl border border-line bg-paper-2 px-3 py-2 text-sm outline-none focus:border-orange" />
            </div>

            {error && <p className="mt-3 text-sm font-semibold text-red-600">{error}</p>}

            <div className="mt-5 flex items-center justify-end gap-3">
              <button onClick={onClose} className="text-sm font-semibold text-smoke hover:text-ink">Annuler</button>
              <button onClick={ouvrirConfirm} disabled={!peutContinuer} className="rounded-full bg-orange px-5 py-2.5 text-sm font-bold text-white hover:brightness-95 disabled:opacity-40">Continuer</button>
            </div>
          </>
        )}
      </div>

      {confirmOpen && etat && (
        <ConfirmDialog
          title="Confirmer la modification"
          message={
            <div className="space-y-1 text-left text-sm">
              {cashCents > 0 && <p><strong>{euro(cashCents / 100)}</strong> encaissés en espèces.</p>}
              {newTotal === 0 ? (
                <p>Dossier <strong>soldé</strong> : plus aucun prélèvement.</p>
              ) : (
                <>
                  <p className="text-smoke">Nouvel échéancier :</p>
                  {(mode === "personnalise"
                    ? perso.map((p, i) => ({ montantCents: parseCents(p.montantStr), date: p.date, numero: i + 1 }))
                    : apercu.lignes
                  ).map((l, i) => (
                    <p key={i}><strong>{euro(l.montantCents / 100)}</strong> le {dateFr(l.date)}</p>
                  ))}
                  <p className="mt-1 text-smoke">Reste {euro(newTotal / 100)}, prélevé automatiquement sur la carte.</p>
                </>
              )}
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

function ModeBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      className={`flex-1 rounded-xl border px-3 py-2 text-sm font-semibold transition-colors ${active ? "border-orange bg-orange-50 text-orange" : "border-line text-ink hover:border-orange/40"}`}>
      {children}
    </button>
  );
}
