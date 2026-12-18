"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ============================================================================
// [027] Persistance des filtres/recherche/tri dans l'URL (query params) — SOURCE
// UNIQUE (Adhérents, Trombinoscope). Lecture au montage (donc restaurée au retour
// sur une fiche, par le bouton retour app/navigateur ou le geste mobile) ; mise à
// jour SANS rechargement et SANS empiler d'entrée d'historique (history.replaceState).
// Valeur inconnue/invalide → ignorée (repli sur le défaut). Un lien copié rouvre la
// même vue. Entièrement client, aucun aller-retour serveur.
// ============================================================================

export type ParamDef = {
  def: string; // valeur par défaut (= "pas de filtre")
  valide?: readonly string[] | ((v: string) => boolean); // validation (sinon def)
};

export function estValide(def: ParamDef, v: string): boolean {
  if (!def.valide) return true;
  return typeof def.valide === "function" ? def.valide(v) : def.valide.includes(v);
}

// PUR (testable) : lit un jeu de filtres depuis une query string. Valeur
// inconnue/invalide → repli sur le défaut, sans erreur.
export function parseFiltres<K extends string>(search: string, defs: Record<K, ParamDef>): Record<K, string> {
  const out = {} as Record<K, string>;
  const sp = new URLSearchParams(search);
  for (const k of Object.keys(defs) as K[]) {
    const brut = sp.get(k);
    out[k] = brut != null && estValide(defs[k], brut) ? brut : defs[k].def;
  }
  return out;
}

// PUR : sérialise les filtres en query string, en N'ÉCRIVANT QUE les valeurs ≠
// défaut (URL propre, copiable) ; préserve les autres paramètres déjà présents.
export function serialiserFiltres<K extends string>(valeurs: Record<K, string>, defs: Record<K, ParamDef>, baseSearch = ""): string {
  const sp = new URLSearchParams(baseSearch);
  for (const k of Object.keys(defs) as K[]) {
    if (valeurs[k] && valeurs[k] !== defs[k].def) sp.set(k, valeurs[k]);
    else sp.delete(k);
  }
  return sp.toString();
}

function lireURL<K extends string>(defs: Record<K, ParamDef>): Record<K, string> {
  return parseFiltres(typeof window === "undefined" ? "" : window.location.search, defs);
}

/**
 * Synchronise un jeu de filtres avec l'URL. `valeurs` est la source de vérité React ;
 * chaque `set` met à jour l'état ET l'URL (replaceState, pas d'entrée d'historique).
 * Au montage (y compris après un retour qui remonte la page), on relit l'URL réelle.
 */
export function useFiltresUrl<K extends string>(defs: Record<K, ParamDef>): {
  valeurs: Record<K, string>;
  set: (k: K, v: string) => void;
  reset: () => void;
  actifs: K[];
} {
  // SSR + 1er rendu client : valeurs par défaut (évite tout mismatch d'hydratation).
  const [valeurs, setValeurs] = useState<Record<K, string>>(() => {
    const out = {} as Record<K, string>;
    for (const k of Object.keys(defs) as K[]) out[k] = defs[k].def;
    return out;
  });
  // defs est figé à l'usage : on garde une référence stable.
  const defsRef = useRef(defs);

  // Au montage : lire l'URL réelle (filtres restaurés au retour / lien partagé).
  useEffect(() => {
    setValeurs(lireURL(defsRef.current));
  }, []);

  const ecrireURL = useCallback((v: Record<K, string>) => {
    if (typeof window === "undefined") return;
    const qs = serialiserFiltres(v, defsRef.current, window.location.search);
    const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(window.history.state, "", url);
  }, []);

  const set = useCallback((k: K, val: string) => {
    setValeurs((prev) => {
      const next = { ...prev, [k]: val };
      ecrireURL(next);
      return next;
    });
  }, [ecrireURL]);

  const reset = useCallback(() => {
    setValeurs(() => {
      const out = {} as Record<K, string>;
      for (const k of Object.keys(defsRef.current) as K[]) out[k] = defsRef.current[k].def;
      ecrireURL(out);
      return out;
    });
  }, [ecrireURL]);

  const actifs = (Object.keys(defs) as K[]).filter((k) => valeurs[k] !== defs[k].def);
  return { valeurs, set, reset, actifs };
}

// ============================================================================
// [027] Restauration de la position de défilement au retour sur une liste.
// On enregistre scrollY (déclenché au défilement, via sessionStorage, clé = URL de
// la liste) et on le restaure au montage une fois le contenu prêt (après le paint).
// ============================================================================
export function useScrollRestore(ready: boolean) {
  const key = typeof window === "undefined" ? "scroll:x" : `scroll:${window.location.pathname}${window.location.search}`;
  const restored = useRef(false);

  // Enregistrement continu (léger) de la position courante.
  useEffect(() => {
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        try { sessionStorage.setItem(`scroll:${window.location.pathname}${window.location.search}`, String(window.scrollY)); } catch { /* quota / privé */ }
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => { window.removeEventListener("scroll", onScroll); cancelAnimationFrame(raf); };
  }, []);

  // Restauration : une seule fois, dès que le contenu est prêt (hauteur disponible).
  useEffect(() => {
    if (!ready || restored.current) return;
    restored.current = true;
    let saved: number | null = null;
    try { const v = sessionStorage.getItem(key); saved = v == null ? null : Number(v); } catch { saved = null; }
    if (saved != null && saved > 0 && !Number.isNaN(saved)) {
      requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, saved!)));
    }
  }, [ready, key]);
}
