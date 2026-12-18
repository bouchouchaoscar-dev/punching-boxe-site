"use client";

import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { adminAuthHeaders } from "@/lib/admin-auth";

export type Candidat = { kind: "dossier" | "essai"; id: string; prenom: string; nom: string; type: "jeune" | "adulte" | null; photo: string | null; essai: boolean };

// [028] Recherche d'un adhérent dans l'Historique (Présence) : autocomplétion dès 2
// lettres (prénom NOM, photo, Jeune/Adulte, badge Essai), 8 max, clavier + doigt.
// Endpoint selon le rôle (coach → données minimales). Normalisation côté serveur.
export function RechercheHistorique({ coach, onSelect }: { coach: boolean; onSelect: (c: Candidat) => void }) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<Candidat[]>([]);
  const [open, setOpen] = useState(false);
  const [actif, setActif] = useState(0); // index surligné (clavier)
  const ref = useRef<HTMLDivElement>(null);
  const base = coach ? "/api/coach/presence/recherche-historique" : "/api/admin/presence/recherche-historique";

  // Recherche débouncée (aucune requête par frappe isolée ; min 2 lettres serveur).
  useEffect(() => {
    if (q.trim().length < 2) { setRes([]); setOpen(false); return; }
    const t = setTimeout(() => {
      fetch(`${base}?q=${encodeURIComponent(q.trim())}`, { headers: adminAuthHeaders(), cache: "no-store" })
        .then((r) => r.json())
        .then((d) => { setRes(d.candidats ?? []); setActif(0); setOpen(true); })
        .catch(() => { setRes([]); setOpen(false); });
    }, 220);
    return () => clearTimeout(t);
  }, [q, base]);

  // Fermeture au clic extérieur.
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  function choisir(c: Candidat) { setOpen(false); setQ(""); setRes([]); onSelect(c); }

  function onKey(e: React.KeyboardEvent) {
    if (!open || res.length === 0) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActif((i) => Math.min(i + 1, res.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActif((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); if (res[actif]) choisir(res[actif]); }
    else if (e.key === "Escape") setOpen(false);
  }

  return (
    <div ref={ref} className="relative">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-smoke" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onFocus={() => res.length > 0 && setOpen(true)}
          onKeyDown={onKey}
          placeholder="Rechercher un adhérent"
          role="combobox"
          aria-expanded={open}
          aria-controls="recherche-historique-liste"
          className="focus-ring w-full rounded-xl border border-line bg-white py-2.5 pl-9 pr-3 text-sm outline-none focus:border-orange md:w-96"
        />
      </div>

      {open && res.length > 0 && (
        <ul id="recherche-historique-liste" role="listbox" className="absolute z-50 mt-1 max-h-80 w-full overflow-y-auto rounded-xl border border-line bg-white py-1 shadow-lg md:w-96">
          {res.map((c, i) => (
            <li key={`${c.kind}-${c.id}`} role="option" aria-selected={i === actif}>
              <button
                onMouseEnter={() => setActif(i)}
                onClick={() => choisir(c)}
                className={`flex w-full items-center gap-3 px-3 py-2 text-left text-sm ${i === actif ? "bg-orange-50" : "hover:bg-paper-2"}`}
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-paper-2 text-xs font-bold text-smoke">
                  {c.photo ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={c.photo} alt="" className="h-full w-full object-cover" />
                  ) : (
                    `${c.prenom[0] ?? ""}${c.nom[0] ?? ""}`.toUpperCase()
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate font-semibold text-ink">
                  {c.prenom} {c.nom}
                </span>
                {c.essai ? (
                  <span className="shrink-0 rounded-full bg-paper-2 px-2 py-0.5 text-[0.65rem] font-bold uppercase text-smoke">Essai</span>
                ) : c.type ? (
                  <span className="shrink-0 text-[0.65rem] font-semibold uppercase tracking-wide text-smoke">{c.type === "jeune" ? "Jeune" : "Adulte"}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
