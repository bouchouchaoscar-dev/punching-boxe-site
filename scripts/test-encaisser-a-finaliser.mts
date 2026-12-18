// [026] Encaisser des espèces sur un dossier « paiement à finaliser » : soldé /
// partiel reste espèces / partiel reste carte, sécurité Stripe (PI/SI), idempotence,
// dépassement, déjà soldé. Faux Supabase (avec rpc) + faux Stripe en mémoire.
// Exécuter : npx tsx scripts/test-encaisser-a-finaliser.mts
let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};

type Row = Record<string, unknown>;
type Filtre = { k: string; op: "eq" | "in" | "notnull"; v: unknown };
function fakeDb(tables: Record<string, Row[]>) {
  const keep = (rows: Row[], f: Filtre[]) => rows.filter((r) => f.every((x) => (x.op === "in" ? (x.v as unknown[]).includes(r[x.k]) : x.op === "notnull" ? r[x.k] != null : r[x.k] === x.v)));
  const num = (v: unknown) => Number(v || 0);
  const db = {
    _t: tables,
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      const builder = (f: Filtre[]) => {
        const api = {
          eq(k: string, v: unknown) { f.push({ k, op: "eq", v }); return api; },
          is(k: string, v: unknown) { f.push({ k, op: "eq", v }); return api; },
          in(k: string, v: unknown) { f.push({ k, op: "in", v }); return api; },
          not(k: string, _o: string, _v: unknown) { f.push({ k, op: "notnull", v: null }); return api; },
          order() { return api; },
          single: async () => { const m = keep(rows, f); return { data: m[0] ?? null, error: m[0] ? null : { message: "no rows" } }; },
          maybeSingle: async () => ({ data: keep(rows, f)[0] ?? null, error: null }),
          then: (res: (v: unknown) => unknown) => Promise.resolve({ data: keep(rows, f), error: null }).then(res),
        };
        return api;
      };
      return {
        select() { return builder([]); },
        insert(obj: Row) { const dup = obj.id != null && rows.some((r) => r.id === obj.id); if (!dup) rows.push({ ...obj }); const result = dup ? { data: null, error: { message: "duplicate", code: "23505" } } : { data: { ...obj }, error: null }; return { select() { return { single: async () => result, maybeSingle: async () => result }; }, then: (res: (v: unknown) => unknown) => Promise.resolve(result).then(res) }; },
        update(obj: Row) { const f: Filtre[] = []; const apply = () => { const m = keep(rows, f); m.forEach((r) => Object.assign(r, obj)); return m; }; const chain = { eq(k: string, v: unknown) { f.push({ k, op: "eq", v }); return chain; }, is(k: string, v: unknown) { f.push({ k, op: "eq", v }); return chain; }, then: (res: (v: unknown) => unknown) => { apply(); return Promise.resolve({ data: null, error: null }).then(res); } }; return chain; },
      };
    },
    async rpc(name: string, a: Record<string, unknown>) {
      if (name !== "encaisser_a_finaliser") return { data: null, error: { message: "unknown fn" } };
      const P = tables.paiements ?? (tables.paiements = []);
      const Ad = tables.adherents ?? [];
      const v = a.p_versement as Row;
      if (P.some((r) => r.id === v.id)) return { data: { deja: true }, error: null };
      // delete placeholders carte (statut != paye ET (numero!=null OU PI!=null))
      for (let i = P.length - 1; i >= 0; i--) { const r = P[i]; if (r.adherent_id === a.p_adherent && r.statut !== "paye" && (r.numero_echeance != null || r.stripe_payment_intent_id != null)) P.splice(i, 1); }
      P.push({ id: v.id, adherent_id: a.p_adherent, montant: num(v.montant), statut: "paye", numero_echeance: null, stripe_payment_intent_id: null, changement_id: null, note: v.note ?? null, date_prevue: "2026-12-18", date_paiement: "2026-12-18T10:00:00Z" });
      const ad = Ad.find((x) => x.id === a.p_adherent);
      if (ad) {
        Object.assign(ad, { stripe_payment_intent_id: null, stripe_setup_intent_id: null, derniere_erreur_stripe: null, derniere_erreur_code: null, statut_paiement: "en_attente", relance_panier_envoyee_at: ad.relance_panier_envoyee_at ?? "2026-12-18", relance_panier_2_envoyee_at: ad.relance_panier_2_envoyee_at ?? "2026-12-18" });
        if (a.p_passer_especes) Object.assign(ad, { mode_paiement: "especes", nb_echeances: 1, prochaine_echeance: null });
      }
      return { data: { deja: false }, error: null };
    },
  };
  return db;
}

function fakeStripe(opts: { piStatus?: string; piThrows?: boolean; siStatus?: string }) {
  const calls = { piRetrieve: 0, piCancel: 0, siRetrieve: 0, siCancel: 0 };
  const stripe = {
    paymentIntents: {
      retrieve: async (id: string) => { calls.piRetrieve++; if (opts.piThrows) throw new Error("stripe down"); return { id, status: opts.piStatus ?? "requires_payment_method" }; },
      cancel: async (id: string) => { calls.piCancel++; return { id, status: "canceled" }; },
    },
    setupIntents: {
      retrieve: async (id: string) => { calls.siRetrieve++; return { id, status: opts.siStatus ?? "requires_payment_method" }; },
      cancel: async (id: string) => { calls.siCancel++; return { id, status: "canceled" }; },
    },
  };
  return { stripe, calls };
}

const { encaisserSurDossierAFinaliser } = await import("../lib/payments");
type SB = Parameters<typeof encaisserSurDossierAFinaliser>[0];
type ST = Parameters<typeof encaisserSurDossierAFinaliser>[2];

const adh = (o: Partial<Row> = {}) => ({ id: "D", prenom: "Lou", nom: "A", email: null, date_naissance: "2000-01-01", annule_at: null, engage_at: null, nb_echeances: 1, echeances_payees: 0, statut_paiement: "en_attente", mode_paiement: "stripe_4x", montant_total: 405, supplement_statut: null, paiement_a_verifier: false, stripe_payment_intent_id: null, stripe_setup_intent_id: "seti_x", prochaine_echeance: null, relance_panier_envoyee_at: null, relance_panier_2_envoyee_at: null, ...o });
const run = (db: ReturnType<typeof fakeDb>, p: Record<string, unknown>, st?: ReturnType<typeof fakeStripe>) =>
  encaisserSurDossierAFinaliser(db as unknown as SB, { adherentId: "D", versementId: "V1", ...p } as Parameters<typeof encaisserSurDossierAFinaliser>[1], st?.stripe as unknown as ST);

console.log("\n== Soldé (espèces = total) : SetupIntent annulé, mode especes, soldé ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: [] });
  const st = fakeStripe({ siStatus: "requires_payment_method" });
  const r = await run(db, { tout: true }, st);
  check("ok + solde", r.ok === true && r.solde === true, r);
  check("SetupIntent annulé avant encaissement", st.calls.siCancel === 1);
  check("ligne espèces 405 € créée", db._t.paiements.some((x) => Number(x.montant) === 405 && x.statut === "paye" && x.numero_echeance == null));
  check("mode especes + confirme_especes (recalc)", db._t.adherents[0].mode_paiement === "especes" && db._t.adherents[0].statut_paiement === "confirme_especes", db._t.adherents[0].statut_paiement);
  check("relances panier fermées", db._t.adherents[0].relance_panier_envoyee_at != null && db._t.adherents[0].relance_panier_2_envoyee_at != null);
  check("SetupIntent effacé en base", db._t.adherents[0].stripe_setup_intent_id == null);
}

console.log("\n== Partiel + reste ESPÈCES : mode especes, en attente ==");
{
  const db = fakeDb({ adherents: [adh({ montant_total: 430, mode_paiement: "stripe_1x", stripe_setup_intent_id: null, stripe_payment_intent_id: "pi_x", nb_echeances: 1 })], changements_formule: [], paiements: [{ id: "ph", adherent_id: "D", montant: 430, statut: "en_attente", numero_echeance: 1, stripe_payment_intent_id: "pi_x", changement_id: null }] });
  const st = fakeStripe({ piStatus: "requires_payment_method" });
  const r = await run(db, { montantEuros: 200 }, st);
  check("ok, non soldé, reste espèces", r.ok === true && r.solde === false && (r as { resteMode: string }).resteMode === "especes", r);
  check("PaymentIntent 1x annulé", st.calls.piCancel === 1);
  check("placeholder carte supprimé", !db._t.paiements.some((x) => x.numero_echeance === 1));
  check("ligne espèces 200 €", db._t.paiements.some((x) => Number(x.montant) === 200 && x.numero_echeance == null));
  check("mode especes, en_attente", db._t.adherents[0].mode_paiement === "especes" && db._t.adherents[0].statut_paiement === "en_attente");
}

console.log("\n== Partiel + reste CARTE : dossier reste carte, intents effacés ==");
{
  const db = fakeDb({ adherents: [adh({ montant_total: 430, mode_paiement: "stripe_4x", stripe_payment_intent_id: null, stripe_setup_intent_id: "seti_y", nb_echeances: 4 })], changements_formule: [], paiements: [] });
  const st = fakeStripe({ siStatus: "requires_payment_method" });
  const r = await run(db, { montantEuros: 200, resteEnCarte: true }, st);
  check("ok, reste carte", r.ok === true && r.solde === false && (r as { resteMode: string }).resteMode === "carte", r);
  check("mode reste carte (stripe_4x)", db._t.adherents[0].mode_paiement === "stripe_4x");
  check("ligne espèces 200 € enregistrée", db._t.paiements.some((x) => Number(x.montant) === 200));
  check("SetupIntent effacé (ancien lien mort)", db._t.adherents[0].stripe_setup_intent_id == null);
  check("SetupIntent annulé chez Stripe", st.calls.siCancel === 1);
}

console.log("\n== PaymentIntent déjà réussi → REFUS + à vérifier, rien encaissé ==");
{
  const db = fakeDb({ adherents: [adh({ mode_paiement: "stripe_1x", stripe_setup_intent_id: null, stripe_payment_intent_id: "pi_ok", montant_total: 430 })], changements_formule: [], paiements: [{ id: "ph", adherent_id: "D", montant: 430, statut: "en_attente", numero_echeance: 1, stripe_payment_intent_id: "pi_ok", changement_id: null }] });
  const st = fakeStripe({ piStatus: "succeeded" });
  const r = await run(db, { tout: true }, st);
  check("refus + aVerifier", r.ok === false && (r as { aVerifier?: boolean }).aVerifier === true, r);
  check("jamais annulé", st.calls.piCancel === 0);
  check("dossier passé à vérifier", db._t.adherents[0].paiement_a_verifier === true);
  check("aucune ligne espèces, placeholder intact", !db._t.paiements.some((x) => x.numero_echeance == null) && db._t.paiements.some((x) => x.numero_echeance === 1));
}

console.log("\n== Stripe en échec → rien enregistré (fail-closed) ==");
{
  const db = fakeDb({ adherents: [adh({ mode_paiement: "stripe_1x", stripe_setup_intent_id: null, stripe_payment_intent_id: "pi_err", montant_total: 430 })], changements_formule: [], paiements: [] });
  const st = fakeStripe({ piThrows: true });
  const r = await run(db, { tout: true }, st);
  check("refus (Stripe KO)", r.ok === false, r);
  check("aucune ligne espèces créée", !db._t.paiements.some((x) => x.statut === "paye"));
}

console.log("\n== Dépassement du reste refusé ; déjà soldé refusé ; double-clic ==");
{
  const db = fakeDb({ adherents: [adh({ montant_total: 430, stripe_setup_intent_id: null })], changements_formule: [], paiements: [] });
  const trop = await run(db, { montantEuros: 500 });
  check("dépassement → refus 400", trop.ok === false && (trop as { status: number }).status === 400);

  const dbSolde = fakeDb({ adherents: [adh({ montant_total: 200, stripe_setup_intent_id: null })], changements_formule: [], paiements: [{ id: "c0", adherent_id: "D", montant: 200, statut: "paye", numero_echeance: null, stripe_payment_intent_id: null, changement_id: null }] });
  const dejaSolde = await run(dbSolde, { tout: true });
  check("déjà soldé → refus 409", dejaSolde.ok === false && (dejaSolde as { status: number }).status === 409);

  // Idempotence par versementId : montant PARTIEL (reste > 0) pour que le 2e appel
  // atteigne la fonction SQL et détecte le versement déjà enregistré.
  const dbDbl = fakeDb({ adherents: [adh({ montant_total: 430, mode_paiement: "stripe_1x", stripe_setup_intent_id: null, nb_echeances: 1 })], changements_formule: [], paiements: [] });
  const st = fakeStripe({});
  const a1 = await run(dbDbl, { montantEuros: 200, versementId: "VX" }, st);
  const a2 = await run(dbDbl, { montantEuros: 200, versementId: "VX" }, st);
  check("double-clic (même versementId) → 1 seule ligne, 2e dejaTraite", a1.ok && a2.ok && (a2 as { dejaTraite?: boolean }).dejaTraite === true && dbDbl._t.paiements.filter((x) => x.statut === "paye").length === 1, [a1, a2]);
}

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
