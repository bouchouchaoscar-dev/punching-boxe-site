-- 025 — MODIFIER L'ÉCHÉANCIER (encaissement espèces sur un dossier carte + recalcul).
-- Regroupe décalage de dates, modification de montants et encaissement espèces dans
-- une opération ATOMIQUE (tout ou rien) : un versement espèces ne doit jamais être
-- enregistré sans que l'échéancier carte restant soit recalculé en conséquence.
--
-- 1) On ÉTEND le journal existant decalages_echeances (réutilisé, aucune table
--    parallèle) : type d'opération, montant espèces, versement lié. Le motif
--    devient facultatif (une modification de montants n'en exige pas forcément).
-- 2) Fonction SQL modifier_echeancier(...) : applique en une transaction le
--    versement espèces, la réécriture des échéances restantes, les suppressions,
--    les ajouts, et la trace au journal. Idempotente par l'actionId (= PK journal).
--    Les mises à jour sont CONDITIONNELLES (statut in en_attente/echec) : si le cron
--    a pris une échéance entre-temps, la fonction LÈVE et toute la transaction est
--    annulée (jamais de double débit, jamais d'échéancier incohérent).
--    Les appels Stripe (inspection/annulation des PaymentIntents en échec) sont faits
--    AVANT, côté serveur ; la fonction ne fait qu'écrire en base.

begin;

-- 1) Journal étendu --------------------------------------------------------
alter table public.decalages_echeances
  add column if not exists type_operation text not null default 'decalage';
alter table public.decalages_echeances
  add column if not exists montant_especes_cents integer;
alter table public.decalages_echeances
  add column if not exists versement_id uuid;
-- Le motif n'est plus obligatoire (modification de montants sans report de dates).
alter table public.decalages_echeances
  alter column motif drop not null;

-- 2) Fonction SQL atomique -------------------------------------------------
create or replace function public.modifier_echeancier(
  p_adherent  uuid,
  p_action    uuid,     -- actionId client = claim idempotent (PK du journal)
  p_versement jsonb,    -- null OU {id, montant, note} (ligne espèces)
  p_updates   jsonb,    -- [{id, montant, date}] échéances existantes réécrites (en_attente)
  p_inserts   jsonb,    -- [{numero, montant, date}] nouvelles échéances (mode personnaliser)
  p_annule    uuid[],   -- échéances retirées (statut 'annule')
  p_journal   jsonb     -- {type_operation, avant, apres, montant_especes_cents, motif, created_by}
) returns jsonb
language plpgsql
as $$
declare
  v_ins integer;
  v_rc  integer;
  u     record;
  i     record;
  v_vid uuid := null;
begin
  if p_versement is not null then
    v_vid := (p_versement->>'id')::uuid;
  end if;

  -- CLAIM idempotent : actionId = PK du journal. Déjà présent → on NE rejoue PAS.
  insert into public.decalages_echeances
    (id, adherent_id, created_by, motif, avant, apres, type_operation, montant_especes_cents, versement_id)
  values (
    p_action, p_adherent,
    coalesce(p_journal->>'created_by', 'admin'),
    nullif(p_journal->>'motif', ''),
    coalesce(p_journal->'avant', '[]'::jsonb),
    coalesce(p_journal->'apres', '[]'::jsonb),
    coalesce(p_journal->>'type_operation', 'echeancier'),
    nullif(p_journal->>'montant_especes_cents', '')::integer,
    v_vid
  )
  on conflict (id) do nothing;
  get diagnostics v_ins = row_count;
  if v_ins = 0 then
    return jsonb_build_object('deja', true);
  end if;

  -- Versement espèces (ligne paiements : numéro null, sans carte, payée).
  if p_versement is not null then
    insert into public.paiements
      (id, adherent_id, montant, statut, numero_echeance, stripe_payment_intent_id, changement_id, note, date_prevue, date_paiement)
    values (
      v_vid, p_adherent, (p_versement->>'montant')::numeric, 'paye',
      null, null, null, nullif(p_versement->>'note', ''), current_date, now()
    )
    on conflict (id) do nothing;
  end if;

  -- Suppressions (échéances retirées par le mode « réduire » ou « personnaliser »).
  if p_annule is not null and array_length(p_annule, 1) is not null then
    update public.paiements
      set statut = 'annule'
      where id = any(p_annule) and adherent_id = p_adherent and statut in ('en_attente', 'echec');
  end if;

  -- Réécriture des échéances existantes → 'en_attente' aux nouveaux montant/date.
  -- CONDITIONNEL (anti-cron) : si une échéance n'est plus en_attente/echec (claim
  -- du cron), l'update ne matche rien → on LÈVE, toute la transaction est annulée.
  for u in select * from jsonb_to_recordset(coalesce(p_updates, '[]'::jsonb)) as x(id uuid, montant numeric, date date)
  loop
    update public.paiements
      set montant = u.montant,
          date_prevue = u.date,
          statut = 'en_attente',
          stripe_payment_intent_id = null,
          echec_a = null,
          rappel_echec_envoye = false,
          mail_echec_envoye = false,
          mail_echec_admin_envoye = false
      where id = u.id and adherent_id = p_adherent and statut in ('en_attente', 'echec');
    get diagnostics v_rc = row_count;
    if v_rc = 0 then
      raise exception 'echeance_indisponible: % (prélèvement en cours, réessayez)', u.id;
    end if;
  end loop;

  -- Ajouts (mode personnaliser : nouvelles échéances).
  for i in select * from jsonb_to_recordset(coalesce(p_inserts, '[]'::jsonb)) as x(numero integer, montant numeric, date date)
  loop
    insert into public.paiements (adherent_id, numero_echeance, montant, statut, date_prevue)
    values (p_adherent, i.numero, i.montant, 'en_attente', i.date);
  end loop;

  return jsonb_build_object('deja', false);
end;
$$;

-- Sécurité : fonction réservée au serveur. Révocation des droits par défaut
-- (public/anon/authenticated) et grant au seul service_role.
revoke execute on function public.modifier_echeancier(uuid, uuid, jsonb, jsonb, jsonb, uuid[], jsonb) from public, anon, authenticated;
grant execute on function public.modifier_echeancier(uuid, uuid, jsonb, jsonb, jsonb, uuid[], jsonb) to service_role;

commit;

notify pgrst, 'reload schema';
