"use client";

import { X } from "lucide-react";

export type Chip = { cle: string; label: string; onRetirer: () => void };

// [027] Puces des filtres ACTIFS sous la barre de recherche (Adhérents, Trombi).
// Chaque croix retire ce filtre seul ; « Tout effacer » les retire tous. Le panneau
// de filtres peut rester fermé : les puces disent ce qui est appliqué. Rien ne se
// retire automatiquement.
export function FiltresChips({ chips, onToutEffacer }: { chips: Chip[]; onToutEffacer: () => void }) {
  if (chips.length === 0) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {chips.map((c) => (
        <button
          key={c.cle}
          onClick={c.onRetirer}
          className="inline-flex items-center gap-1.5 rounded-full border border-orange/40 bg-orange-50 py-1 pl-3 pr-2 text-xs font-semibold text-orange transition-colors hover:border-orange"
          title={`Retirer : ${c.label}`}
          aria-label={`Retirer le filtre ${c.label}`}
        >
          <span className="max-w-[16rem] truncate">{c.label}</span>
          <X className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
        </button>
      ))}
      <button
        onClick={onToutEffacer}
        className="text-xs font-semibold text-smoke underline underline-offset-2 hover:text-ink"
      >
        Tout effacer
      </button>
    </div>
  );
}
