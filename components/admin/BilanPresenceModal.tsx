"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from "recharts";
import { adminAuthHeaders } from "@/lib/admin-auth";
import { DatePicker } from "@/components/ui/DatePicker";
import { toISODate, formatDateCours } from "@/lib/planning";
import type { BilanPresence } from "@/lib/bilan-presence";

type Entete = { prenom: string; nom: string; formule: string; photo: string | null; type: string | null; essai: boolean; statut?: { couleur: "vert" | "orange" | "rouge"; label: string } | null };
type Reponse = { entete: Entete; periode: { from: string; to: string }; bilan: BilanPresence };
type Cible = { dossierId?: string; essaiId?: string };
type Mode = "saison" | "mois" | "perso";

const DOT: Record<string, string> = { vert: "bg-green-500", orange: "bg-orange", rouge: "bg-red-500" };
const pad = (n: number) => String(n).padStart(2, "0");

// [028] Bilan d'assiduité d'une personne (dossier ou essai). Modale large / plein
// écran mobile. Période (saison / mois / personnalisée). Graphique Recharts (mois,
// ou semaines si période courte). Même composant pour l'Historique et la fiche.
export function BilanPresenceModal({ cible, coach, onClose, onVoirFiche }: {
  cible: Cible;
  coach: boolean;
  onClose: () => void;
  onVoirFiche?: () => void;
}) {
  const now = new Date();
  const [mode, setMode] = useState<Mode>("saison");
  const [annee, setAnnee] = useState(now.getFullYear());
  const [mois, setMois] = useState(now.getMonth());
  const [persoDebut, setPersoDebut] = useState(toISODate(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [persoFin, setPersoFin] = useState(toISODate(now));
  const [data, setData] = useState<Reponse | null>(null);
  const [erreur, setErreur] = useState("");
  const [chargement, setChargement] = useState(true);

  const base = coach ? "/api/coach/presence/bilan" : "/api/admin/presence/bilan";
  const cibleQS = cible.essaiId ? `essai=${cible.essaiId}` : `dossier=${cible.dossierId}`;

  // Bornes selon le mode (saison = pas de from/to → défaut serveur).
  const bornes = useMemo(() => {
    if (mode === "mois") {
      const dernier = new Date(annee, mois + 1, 0).getDate();
      return { from: `${annee}-${pad(mois + 1)}-01`, to: `${annee}-${pad(mois + 1)}-${pad(dernier)}` };
    }
    if (mode === "perso") return { from: persoDebut, to: persoFin };
    return null; // saison
  }, [mode, annee, mois, persoDebut, persoFin]);

  const charger = useCallback(() => {
    setChargement(true);
    const qs = bornes ? `&from=${bornes.from}&to=${bornes.to}` : "";
    fetch(`${base}?${cibleQS}${qs}`, { headers: adminAuthHeaders(), cache: "no-store" })
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || "Erreur."); return d as Reponse; })
      .then((d) => { setData(d); setErreur(""); })
      .catch((e) => setErreur(e instanceof Error ? e.message : "Erreur de chargement."))
      .finally(() => setChargement(false));
  }, [base, cibleQS, bornes]);
  useEffect(() => charger(), [charger]);

  const bilan = data?.bilan;
  // Graphique : par semaine pour les périodes courtes (mois / perso ≤ ~10 semaines).
  const parSemaine = mode === "mois" || (mode === "perso" && (bilan?.parSemaine.length ?? 0) <= 12);
  const serie = bilan ? (parSemaine ? bilan.parSemaine : bilan.parMois) : [];

  return (
    <div className="fixed inset-0 z-[70] flex items-stretch justify-center bg-ink/40 sm:items-center sm:p-4" onClick={onClose}>
      <div className="relative flex h-full w-full flex-col overflow-y-auto bg-white p-5 sm:h-auto sm:max-h-[92vh] sm:w-[640px] sm:max-w-[640px] sm:rounded-[1.5rem] sm:p-6" onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} aria-label="Fermer" className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-full text-xl text-smoke hover:bg-paper-2 hover:text-ink">×</button>

        {/* En-tête */}
        {data && (
          <div className="flex items-center gap-3 pr-8">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-paper-2 text-sm font-bold text-smoke">
              {data.entete.photo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={data.entete.photo} alt="" className="h-full w-full object-cover" />
              ) : (
                `${data.entete.prenom[0] ?? ""}${data.entete.nom[0] ?? ""}`.toUpperCase()
              )}
            </span>
            <div className="min-w-0">
              <p className="truncate font-display text-lg font-extrabold uppercase text-ink">{data.entete.prenom} {data.entete.nom}</p>
              <p className="truncate text-sm text-smoke">
                {data.entete.formule}
                {/* Statut de paiement : ADMIN uniquement (jamais côté coach). */}
                {data.entete.statut && (
                  <span className="ml-2 inline-flex items-center gap-1.5">
                    <span className={`h-2.5 w-2.5 rounded-full ${DOT[data.entete.statut.couleur]}`} />
                    <span className="font-semibold">{data.entete.statut.label}</span>
                  </span>
                )}
              </p>
            </div>
          </div>
        )}

        {/* Sélecteur de période */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {(["saison", "mois", "perso"] as Mode[]).map((m) => (
            <button key={m} onClick={() => setMode(m)} className={`rounded-full px-3 py-1.5 text-xs font-semibold ${mode === m ? "bg-ink text-white" : "border border-line bg-white text-ink/70 hover:border-orange"}`}>
              {m === "saison" ? "Saison" : m === "mois" ? "Par mois" : "Période"}
            </button>
          ))}
          {mode === "mois" && (
            <span className="flex items-center gap-1 text-sm">
              <button onClick={() => { const d = new Date(annee, mois - 1, 1); setAnnee(d.getFullYear()); setMois(d.getMonth()); }} aria-label="Mois précédent" className="flex h-7 w-7 items-center justify-center rounded-full border border-line hover:border-orange">‹</button>
              <span className="min-w-[8rem] text-center font-bold capitalize text-ink">{new Date(annee, mois, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" })}</span>
              <button onClick={() => { const d = new Date(annee, mois + 1, 1); setAnnee(d.getFullYear()); setMois(d.getMonth()); }} aria-label="Mois suivant" className="flex h-7 w-7 items-center justify-center rounded-full border border-line hover:border-orange">›</button>
            </span>
          )}
          {mode === "perso" && (
            <span className="flex flex-wrap items-center gap-2">
              <div className="w-36"><DatePicker value={persoDebut} onChange={setPersoDebut} /></div>
              <span className="text-smoke">→</span>
              <div className="w-36"><DatePicker value={persoFin} onChange={setPersoFin} /></div>
            </span>
          )}
        </div>

        {erreur ? (
          <p className="mt-4 rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{erreur}</p>
        ) : chargement && !data ? (
          <p className="mt-6 text-sm text-smoke">Chargement…</p>
        ) : bilan ? (
          <>
            {/* Chiffres clés */}
            <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Chiffre label="Séances" value={String(bilan.total)} accent />
              <Chiffre label="Semaines venues" value={String(bilan.nbSemainesAvecVenue)} />
              <Chiffre label="Dernière venue" value={bilan.derniereVenue ? new Intl.DateTimeFormat("fr-FR").format(new Date(bilan.derniereVenue)) : "—"} />
              <Chiffre label="Moyenne / sem." value={String(bilan.moyenneParSemaine)} hint={`sur ${bilan.nbSemainesReference} sem. d'ouverture`} />
            </div>

            {/* Graphique */}
            {bilan.total > 0 && (
              <div className="mt-4 h-40 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={serie} margin={{ top: 4, right: 4, left: -24, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#eee" />
                    <XAxis dataKey="label" tick={{ fontSize: 10 }} interval="preserveStartEnd" />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10 }} width={28} />
                    <Tooltip cursor={{ fill: "#f5f5f5" }} />
                    <Bar dataKey="n" name="Séances" fill="#f84800" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}

            {/* Répartition par discipline */}
            {bilan.parDiscipline.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {bilan.parDiscipline.map((d) => (
                  <span key={d.label} className="rounded-full border border-line bg-paper-2 px-2.5 py-1 text-xs text-ink"><strong>{d.n}</strong> · {d.label}</span>
                ))}
              </div>
            )}

            {/* Liste chronologique (plus récente d'abord) */}
            <div className="mt-4">
              <h4 className="text-xs font-bold uppercase tracking-wide text-smoke">Séances ({bilan.total})</h4>
              {bilan.total === 0 ? (
                <p className="mt-2 rounded-xl border border-dashed border-line bg-paper-2/40 py-6 text-center text-sm text-smoke">Aucune venue sur cette période.</p>
              ) : (
                <ul className="mt-2 divide-y divide-line rounded-xl border border-line">
                  {bilan.seances.map((s, i) => (
                    <li key={i} className="px-3 py-2 text-sm">
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="font-semibold text-ink">{s.libelle}</span>
                          <span className="block text-xs text-smoke">
                            {formatDateCours(s.date)} · {s.horaire}
                            {s.salle ? ` · ${s.salle}` : ""}
                          </span>
                          <span className="block text-xs text-smoke">
                            {s.discipline} · {s.publicLabel}
                            {s.profs.length > 0 ? ` · ${s.profs.join(", ")}` : ""}
                          </span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-1">
                          {s.essai && <Badge tone="gris">Essai</Badge>}
                          {s.horsFormule && <Badge tone="ambre">Hors formule</Badge>}
                          {s.ponctuelle && <Badge tone="ink">Ponctuelle</Badge>}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        ) : null}

        {/* Voir la fiche (admin) */}
        {!coach && onVoirFiche && cible.dossierId && (
          <div className="mt-5 flex justify-end">
            <button onClick={onVoirFiche} className="rounded-full bg-orange px-5 py-2.5 text-sm font-bold text-white hover:brightness-95">Voir la fiche</button>
          </div>
        )}
      </div>
    </div>
  );
}

function Chiffre({ label, value, accent, hint }: { label: string; value: string; accent?: boolean; hint?: string }) {
  return (
    <div className={`rounded-xl border p-3 text-center ${accent ? "border-transparent bg-ink text-white" : "border-line bg-paper-2"}`}>
      <p className={`text-[0.6rem] font-bold uppercase tracking-wide ${accent ? "text-white/60" : "text-smoke"}`}>{label}</p>
      <p className={`font-display mt-1 text-xl font-black ${accent ? "text-white" : "text-ink"}`}>{value}</p>
      {hint ? <p className={`mt-0.5 text-[0.6rem] leading-tight ${accent ? "text-white/60" : "text-smoke"}`}>{hint}</p> : null}
    </div>
  );
}
function Badge({ tone, children }: { tone: "gris" | "ambre" | "ink"; children: React.ReactNode }) {
  const cls = tone === "ambre" ? "bg-orange-50 text-orange" : tone === "ink" ? "bg-ink text-white" : "bg-paper-2 text-smoke";
  return <span className={`rounded-full px-2 py-0.5 text-[0.6rem] font-bold uppercase ${cls}`}>{children}</span>;
}
