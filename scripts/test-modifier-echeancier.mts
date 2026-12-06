// [025] modifierEcheancier : encaissement espèces sur un dossier carte + recalcul
// atomique (répartir/réduire/personnaliser), sécurité PI des échecs, idempotence,
// suppression du versement, cohérence recalcul. Faux Supabase (avec rpc) en mémoire.
// Exécuter : npx tsx scripts/test-modifier-echeancier.mts
import { readFileSync } from "node:fs";

let ok = 0, ko = 0;
const check = (l: string, c: boolean, g?: unknown) => {
  if (c) { ok++; console.log(`  ✓ ${l}`); }
  else { ko++; console.log(`  ✗ ${l}` + (g !== undefined ? `  → ${JSON.stringify(g)}` : "")); }
};

type Row = Record<string, unknown>;
type Filtre = { k: string; op: "eq" | "in" | "notnull"; v: unknown };
function fakeDb(tables: Record<string, Row[]>) {
  const keep = (rows: Row[], f: Filtre[]) =>
    rows.filter((r) => f.every((x) => (x.op === "in" ? (x.v as unknown[]).includes(r[x.k]) : x.op === "notnull" ? r[x.k] != null : r[x.k] === x.v)));
  const num = (v: unknown) => Number(v || 0);
  const db = {
    _t: tables,
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      const builder = (f: Filtre[], countMode = false) => {
        const api = {
          eq(k: string, v: unknown) { f.push({ k, op: "eq", v }); return api; },
          is(k: string, v: unknown) { f.push({ k, op: "eq", v }); return api; },
          in(k: string, v: unknown) { f.push({ k, op: "in", v }); return api; },
          not(k: string, _o: string, _v: unknown) { f.push({ k, op: "notnull", v: null }); return api; },
          order() { return api; },
          single: async () => { const m = keep(rows, f); return { data: m[0] ?? null, error: m[0] ? null : { message: "no rows" } }; },
          maybeSingle: async () => ({ data: keep(rows, f)[0] ?? null, error: null }),
          then: (res: (v: unknown) => unknown) => { const m = keep(rows, f); return Promise.resolve(countMode ? { count: m.length, error: null } : { data: m, error: null }).then(res); },
        };
        return api;
      };
      return {
        select(_c?: string, opts?: { count?: string }) { return builder([], !!opts?.count); },
        insert(obj: Row) {
          const dup = obj.id != null && rows.some((r) => r.id === obj.id);
          if (!dup) rows.push({ ...obj });
          const result = dup ? { data: null, error: { message: "duplicate key", code: "23505" } } : { data: { ...obj }, error: null };
          return { select() { return { single: async () => result, maybeSingle: async () => result }; }, then: (res: (v: unknown) => unknown) => Promise.resolve(result).then(res) };
        },
        update(obj: Row) {
          const f: Filtre[] = [];
          const apply = () => { const m = keep(rows, f); m.forEach((r) => Object.assign(r, obj)); return m; };
          const chain = {
            eq(k: string, v: unknown) { f.push({ k, op: "eq", v }); return chain; },
            is(k: string, v: unknown) { f.push({ k, op: "eq", v }); return chain; },
            in(k: string, v: unknown) { f.push({ k, op: "in", v }); return chain; },
            not(k: string, _o: string, _v: unknown) { f.push({ k, op: "notnull", v: null }); return chain; },
            select() { return { single: async () => { const m = apply(); return { data: m[0] ?? null, error: null }; }, maybeSingle: async () => { const m = apply(); return { data: m[0] ?? null, error: null }; } }; },
            then: (res: (v: unknown) => unknown) => { apply(); return Promise.resolve({ data: null, error: null }).then(res); },
          };
          return chain;
        },
        delete() {
          const f: Filtre[] = [];
          const chain = {
            eq(k: string, v: unknown) { f.push({ k, op: "eq", v }); return chain; },
            then: (res: (v: unknown) => unknown) => { const m = keep(rows, f); for (const r of m) { const i = rows.indexOf(r); if (i >= 0) rows.splice(i, 1); } return Promise.resolve({ data: null, error: null }).then(res); },
          };
          return chain;
        },
      };
    },
    // Mime la fonction SQL modifier_echeancier (atomicité simulée : on applique en
    // mémoire ; une mise à jour conditionnelle qui ne matche rien renvoie l'erreur
    // echeance_indisponible, comme le RAISE côté Postgres).
    async rpc(name: string, a: Record<string, unknown>) {
      if (name !== "modifier_echeancier") return { data: null, error: { message: "unknown fn" } };
      const J = tables.decalages_echeances ?? (tables.decalages_echeances = []);
      const P = tables.paiements ?? (tables.paiements = []);
      const adh = a.p_adherent as string;
      if (J.some((r) => r.id === a.p_action)) return { data: { deja: true }, error: null };
      const j = a.p_journal as Row;
      J.push({ id: a.p_action, adherent_id: adh, type_operation: j.type_operation, montant_especes_cents: j.montant_especes_cents, motif: j.motif, avant: j.avant, apres: j.apres, versement_id: (a.p_versement as Row | null)?.id ?? null });
      const v = a.p_versement as Row | null;
      if (v && !P.some((r) => r.id === v.id)) P.push({ id: v.id, adherent_id: adh, montant: num(v.montant), statut: "paye", numero_echeance: null, stripe_payment_intent_id: null, changement_id: null, note: v.note ?? null, date_prevue: "2026-12-06", date_paiement: "2026-12-06T10:00:00Z" });
      for (const id of (a.p_annule as string[]) ?? []) { const r = P.find((x) => x.id === id && x.adherent_id === adh && ["en_attente", "echec"].includes(x.statut as string)); if (r) r.statut = "annule"; }
      for (const u of (a.p_updates as Row[]) ?? []) {
        const r = P.find((x) => x.id === u.id && x.adherent_id === adh && ["en_attente", "echec"].includes(x.statut as string));
        if (!r) return { data: null, error: { message: "echeance_indisponible: " + u.id } };
        Object.assign(r, { montant: num(u.montant), date_prevue: u.date, statut: "en_attente", stripe_payment_intent_id: null, echec_a: null, rappel_echec_envoye: false, mail_echec_envoye: false, mail_echec_admin_envoye: false });
      }
      let maxNum = Math.max(0, ...P.filter((x) => x.adherent_id === adh && x.numero_echeance != null).map((x) => num(x.numero_echeance)));
      for (const i of (a.p_inserts as Row[]) ?? []) { P.push({ id: "new-" + (++maxNum), adherent_id: adh, numero_echeance: num(i.numero), montant: num(i.montant), statut: "en_attente", date_prevue: i.date, stripe_payment_intent_id: null }); }
      return { data: { deja: false }, error: null };
    },
  };
  return db;
}

function fakeStripe(opts: { retrieveStatus?: string; cancelStatus?: string }) {
  const calls = { retrieve: 0, cancel: 0 };
  const stripe = { paymentIntents: {
    retrieve: async (id: string) => { calls.retrieve++; return { id, status: opts.retrieveStatus ?? "requires_payment_method" }; },
    cancel: async (id: string) => { calls.cancel++; return { id, status: opts.cancelStatus ?? "canceled" }; },
  } };
  return { stripe, calls };
}

const { modifierEcheancier, supprimerVersementEspeces } = await import("../lib/payments");
type SB = Parameters<typeof modifierEcheancier>[0];
type ST = Parameters<typeof modifierEcheancier>[2];

const adh = (o: Partial<Row> = {}) => ({ id: "D", prenom: "Léa", nom: "T", email: null, date_naissance: "2000-01-01", annule_at: null, engage_at: "2026-09-01", nb_echeances: 2, echeances_payees: 0, statut_paiement: "en_attente", mode_paiement: "stripe_2x", montant_total: 100, stripe_customer_id: "cus", supplement_statut: null, paiement_a_verifier: false, mail_dossier_complet_envoye: true, ...o });
const ech = (o: Partial<Row> & { id: string }): Row => ({ adherent_id: "D", montant: 50, statut: "en_attente", numero_echeance: 1, date_prevue: "2027-01-05", stripe_payment_intent_id: null, changement_id: null, echec_a: null, rappel_echec_envoye: false, mail_echec_envoye: false, mail_echec_admin_envoye: false, ...o });
const deux = () => [ech({ id: "p1", numero_echeance: 1, date_prevue: "2027-01-05" }), ech({ id: "p2", numero_echeance: 2, date_prevue: "2027-02-05" })];
const run = (db: ReturnType<typeof fakeDb>, p: Record<string, unknown>, st?: ReturnType<typeof fakeStripe>) =>
  modifierEcheancier(db as unknown as SB, { adherentId: "D", actionId: "A", montantEspecesEuros: 0, mode: "repartir", demainISO: "2026-12-10", ...p } as Parameters<typeof modifierEcheancier>[1], st?.stripe as unknown as ST);

console.log("\n== 100 € sur 2, 50 € espèces : mode a = 2 × 25 € ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 50, mode: "repartir" });
  const P = (id: string) => db._t.paiements.find((x) => x.id === id)!;
  check("ok", r.ok === true, r);
  check("p1 = 25 €, p2 = 25 €", Number(P("p1").montant) === 25 && Number(P("p2").montant) === 25, [P("p1").montant, P("p2").montant]);
  check("ligne espèces 50 € créée", db._t.paiements.some((x) => x.numero_echeance == null && Number(x.montant) === 50 && x.statut === "paye"));
  check("journal type 'echeancier' + montant espèces 5000", db._t.decalages_echeances[0].type_operation === "echeancier" && db._t.decalages_echeances[0].montant_especes_cents === 5000);
  check("non soldé → statut en_attente", db._t.adherents[0].statut_paiement === "en_attente", db._t.adherents[0].statut_paiement);
}

console.log("\n== 100 € sur 2, 50 € espèces : mode b (k=1) = 1 × 50 € ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 50, mode: "reduire", kGardees: 1 });
  const P = (id: string) => db._t.paiements.find((x) => x.id === id)!;
  check("ok", r.ok === true, r);
  check("p1 = 50 €", Number(P("p1").montant) === 50);
  check("p2 annulée", P("p2").statut === "annule", P("p2").statut);
}

console.log("\n== Espèces = tout le reste dû → soldé, aucun prélèvement ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 100, mode: "repartir" });
  check("ok + solde", r.ok === true && r.solde === true, r);
  check("aucune échéance à prélever (en_attente)", !db._t.paiements.some((x) => x.numero_echeance != null && x.statut === "en_attente"));
  check("les 2 échéances annulées", db._t.paiements.filter((x) => x.numero_echeance != null && x.statut === "annule").length === 2);
  check("dossier soldé → statut paye", db._t.adherents[0].statut_paiement === "paye", db._t.adherents[0].statut_paiement);
  check("prochaine échéance effacée", db._t.adherents[0].prochaine_echeance == null);
}

console.log("\n== Dépassement du reste dû refusé par le serveur ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 150, mode: "repartir" });
  check("refus 400", r.ok === false && (r as { status: number }).status === 400, r);
  check("rien écrit (aucune ligne espèces)", !db._t.paiements.some((x) => x.numero_echeance == null));
}

console.log("\n== Échéance sous 0,50 € en mode a → propose le mode b ==");
{
  // reste 100, espèces 99,20 → newTotal 0,80 € sur 2 → 0,40 € < 0,50 → sousMinimum.
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 99.2, mode: "repartir" });
  check("refus + proposeReduire + maxEcheances", r.ok === false && (r as { proposeReduire?: boolean }).proposeReduire === true && (r as { maxEcheances?: number }).maxEcheances === 1, r);
}

console.log("\n== Échec régularisé : PI requires_action annulé puis réécrit ==");
{
  const db = fakeDb({ adherents: [adh({ nb_echeances: 1, montant_total: 50, statut_paiement: "echec_paiement" })], changements_formule: [], paiements: [ech({ id: "p1", numero_echeance: 1, montant: 50, statut: "echec", stripe_payment_intent_id: "pi_3ds" })], decalages_echeances: [] });
  const st = fakeStripe({ retrieveStatus: "requires_action", cancelStatus: "canceled" });
  // Espèces 20 € sur un reste de 50 → newTotal 30 € sur 1 échéance en échec régularisée.
  const r = await run(db, { montantEspecesEuros: 20, mode: "repartir" }, st);
  const p1 = db._t.paiements.find((x) => x.id === "p1")!;
  check("PI inspecté puis annulé", st.calls.retrieve === 1 && st.calls.cancel === 1);
  check("échéance régularisée : 30 €, en_attente, PI effacé", Number(p1.montant) === 30 && p1.statut === "en_attente" && p1.stripe_payment_intent_id == null, p1);
  check("ok", r.ok === true);
}

console.log("\n== Échec : PI succeeded → REFUSÉ, dossier « à vérifier » ==");
{
  const db = fakeDb({ adherents: [adh({ nb_echeances: 1, montant_total: 50, statut_paiement: "echec_paiement" })], changements_formule: [], paiements: [ech({ id: "p1", numero_echeance: 1, montant: 50, statut: "echec", stripe_payment_intent_id: "pi_ok" })], decalages_echeances: [] });
  const st = fakeStripe({ retrieveStatus: "succeeded" });
  const r = await run(db, { montantEspecesEuros: 20, mode: "repartir" }, st);
  const p1 = db._t.paiements.find((x) => x.id === "p1")!;
  check("refus + aVerifier", r.ok === false && (r as { aVerifier?: boolean }).aVerifier === true, r);
  check("jamais annulé chez Stripe", st.calls.cancel === 0);
  check("échéance intacte (50 €, echec, PI conservé)", Number(p1.montant) === 50 && p1.statut === "echec" && p1.stripe_payment_intent_id === "pi_ok");
  check("dossier passé à vérifier", db._t.adherents[0].paiement_a_verifier === true);
  check("aucune ligne espèces, aucun journal", !db._t.paiements.some((x) => x.numero_echeance == null) && db._t.decalages_echeances.length === 0);
}

console.log("\n== Personnaliser : somme ≠ reste refusée ; dates passées refusées ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r1 = await run(db, { mode: "personnalise", personnalise: [{ montantCents: 3000, date: "2027-01-05" }, { montantCents: 3000, date: "2027-02-05" }] });
  check("somme 60 ≠ reste 100 → refus", r1.ok === false, r1);
  const r2 = await run(db, { mode: "personnalise", personnalise: [{ montantCents: 10000, date: "2020-01-01" }] });
  check("date passée → refus", r2.ok === false, r2);
  const r3 = await run(db, { mode: "personnalise", personnalise: [{ montantCents: 6000, date: "2027-02-05" }, { montantCents: 4000, date: "2027-01-05" }] });
  check("ordre non conservé → refus", r3.ok === false, r3);
}

console.log("\n== Personnaliser : 100 € en 3 échéances (ajout) ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const r = await run(db, { mode: "personnalise", personnalise: [
    { montantCents: 4000, date: "2027-01-05" }, { montantCents: 3000, date: "2027-02-05" }, { montantCents: 3000, date: "2027-03-05" },
  ] });
  check("ok", r.ok === true, r);
  const enAttente = db._t.paiements.filter((x) => x.numero_echeance != null && x.statut === "en_attente");
  check("3 échéances en attente (1 ajoutée)", enAttente.length === 3, enAttente.map((x) => x.montant));
  check("somme = 100 €", enAttente.reduce((s, x) => s + Number(x.montant), 0) === 100);
}

console.log("\n== Double-clic : même actionId → une seule opération ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  const args = { montantEspecesEuros: 50, mode: "repartir" as const };
  const r1 = await run(db, args);
  const r2 = await run(db, args);
  check("1er ok, 2e dejaTraite", r1.ok === true && r2.ok === true && (r2 as { dejaTraite?: boolean }).dejaTraite === true, [r1, r2]);
  check("une seule ligne espèces", db._t.paiements.filter((x) => x.numero_echeance == null).length === 1);
  check("un seul enregistrement journal", db._t.decalages_echeances.length === 1);
}

console.log("\n== Croisement cron : un prélèvement en cours → refus, aucune écriture ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: [
    ech({ id: "p1", numero_echeance: 1, statut: "en_cours", date_prevue: "2027-01-05" }), // claim du cron
    ech({ id: "p2", numero_echeance: 2, date_prevue: "2027-02-05" }),
  ], decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 50, mode: "repartir" });
  check("refus 409 (prélèvement en cours)", r.ok === false && (r as { status: number }).status === 409, r);
  check("aucune ligne espèces créée", !db._t.paiements.some((x) => x.numero_echeance == null));
  check("montants inchangés (aucun prélèvement à l'ancien montant forcé)", db._t.paiements.every((x) => Number(x.montant) === 50));
  check("aucun journal", db._t.decalages_echeances.length === 0);
}

console.log("\n== Suppression du versement espèces : l'écart redevient dû ==");
{
  const db = fakeDb({ adherents: [adh()], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  await run(db, { montantEspecesEuros: 50, mode: "repartir" }); // → 2×25 + cash 50
  const cash = db._t.paiements.find((x) => x.numero_echeance == null)!;
  const del = await supprimerVersementEspeces(db as unknown as SB, { adherentId: "D", versementId: cash.id as string });
  check("suppression ok", del.ok === true, del);
  check("ligne espèces retirée", !db._t.paiements.some((x) => x.id === cash.id));
  // Échéancier INCHANGÉ (reste 2×25) ; mais le dossier n'est plus soldé et l'écart
  // (50 €) redevient dû (recalcul : carte 0 + espèces 0 < 100 → en_attente).
  check("échéancier conservé (2 × 25 €)", db._t.paiements.filter((x) => x.numero_echeance != null && x.statut === "en_attente").length === 2);
  check("dossier repasse en_attente (non soldé)", db._t.adherents[0].statut_paiement === "en_attente", db._t.adherents[0].statut_paiement);
}

console.log("\n== Réduction 4 → 2 : nb_echeances et engagement recalculés ==");
{
  const q = () => [1, 2, 3, 4].map((n) => ech({ id: "q" + n, numero_echeance: n, montant: 25, date_prevue: `2027-0${n}-05` }));
  const db = fakeDb({ adherents: [adh({ nb_echeances: 4, montant_total: 100 })], changements_formule: [], paiements: q(), decalages_echeances: [] });
  const r = await run(db, { montantEspecesEuros: 0, mode: "reduire", kGardees: 2 }); // pas d'espèces, juste réduire
  check("ok", r.ok === true, r);
  const enAttente = db._t.paiements.filter((x) => x.numero_echeance != null && x.statut === "en_attente");
  check("2 échéances conservées à 50 €", enAttente.length === 2 && enAttente.every((x) => Number(x.montant) === 50), enAttente.map((x) => x.montant));
  check("2 échéances annulées", db._t.paiements.filter((x) => x.statut === "annule").length === 2);
  check("nb_echeances recalculé 4 → 2 (en-tête/compteur justes)", db._t.adherents[0].nb_echeances === 2, db._t.adherents[0].nb_echeances);
}

console.log("\n== Dossier carte soldé en espèces : engagé + statut paye ==");
{
  const db = fakeDb({ adherents: [adh({ engage_at: null })], changements_formule: [], paiements: deux(), decalages_echeances: [] });
  await run(db, { montantEspecesEuros: 100, mode: "repartir" });
  check("engage_at posé (argent reçu)", db._t.adherents[0].engage_at != null);
  check("echeances_payees inchangé (espèces ≠ échéance carte)", db._t.adherents[0].echeances_payees === 0, db._t.adherents[0].echeances_payees);
}

console.log("\n== Non-confusion espèces / adhésion (garde statique FicheAdherent) ==");
{
  const src = readFileSync("components/admin/FicheAdherent.tsx", "utf8");
  check("supplementImmediat exclut les versements espèces de cotisation", src.includes("estVersementCotisationEspeces") && /!estVersementCotisationEspeces\(p\)/.test(src));
  check("en-tête « Carte — N fois » dérivé de nb_echeances", src.includes("Carte — ${adherent.nb_echeances} fois"));
  const fac = readFileSync("lib/pdf/facture-gen.tsx", "utf8");
  check("facture : « et espèces » pour un dossier mixte", fac.includes('et espèces'));
  check("facture : réglé inclut les espèces (non soldé)", fac.includes("cashCotisationEuros"));
}

console.log(`\nRésultat : ${ok} OK / ${ko} KO`);
process.exit(ko === 0 ? 0 : 1);
