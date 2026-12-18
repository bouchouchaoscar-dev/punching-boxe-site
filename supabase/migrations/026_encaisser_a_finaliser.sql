-- 026 — Encaisser des espèces sur un dossier « paiement à finaliser » (carte choisie,
-- aucun mode, ou carte 1x / espèces, rien encaissé). Enregistre le(s) versement(s)
-- espèces et met le dossier dans le bon état, ATOMIQUEMENT. L'invalidation Stripe
-- (PaymentIntent 1x / SetupIntent) est faite AVANT côté serveur ; la fonction écrit
-- seulement en base.
--
-- SÉCURITÉ DES LIGNES paiements (jamais de DELETE) :
--   - on passe en 'annule' UNIQUEMENT les placeholders de COTISATION non encaissés
--     (statut in en_attente/echec ET changement_id null) ;
--   - les lignes paye / rembourse / en_cours (claim du cron) et les lignes de
--     SUPPLÉMENT de changement de formule (changement_id non null) ne sont JAMAIS
--     touchées ;
--   - s'il existe une ligne en_cours (prélèvement en route), on LÈVE : rien n'est
--     écrit (même garde que modifier_echeancier).
-- Idempotence : id du 1er versement (clé primaire paiements). recalculerEtatPaiement
-- reste le SEUL écrivain des statuts dérivés (appelé après).

begin;

create or replace function public.encaisser_a_finaliser(
  p_adherent        uuid,
  p_versements      jsonb,    -- [{id, montant, note, changement_id}] (cotisation puis suppléments)
  p_passer_especes  boolean
) returns jsonb
language plpgsql
as $$
declare r jsonb; v_first uuid;
begin
  -- Un prélèvement est en cours (claim du cron) → refus atomique, rien écrit.
  if exists (select 1 from public.paiements where adherent_id = p_adherent and statut = 'en_cours') then
    raise exception 'prelevement_en_cours';
  end if;

  v_first := (p_versements->0->>'id')::uuid;
  if v_first is null then raise exception 'versement_manquant'; end if;
  -- Idempotence : versement déjà enregistré (rejeu / double-clic) → on ne refait rien.
  if exists (select 1 from public.paiements where id = v_first) then
    return jsonb_build_object('deja', true);
  end if;

  -- Annule SEULEMENT les placeholders de COTISATION non encaissés (jamais paye/
  -- rembourse/en_cours, jamais un supplément, jamais une ligne déjà annulée).
  update public.paiements set statut = 'annule'
    where adherent_id = p_adherent
      and statut in ('en_attente', 'echec')
      and changement_id is null;

  -- Enregistre le(s) versement(s) espèces (cotisation + éventuel supplément). Un
  -- versement de supplément porte son changement_id (il réduit CE supplément, sans
  -- le faire disparaître : la ligne du changement n'est jamais annulée).
  for r in select * from jsonb_array_elements(p_versements)
  loop
    insert into public.paiements
      (id, adherent_id, montant, statut, numero_echeance, stripe_payment_intent_id, changement_id, note, date_prevue, date_paiement)
    values (
      (r->>'id')::uuid, p_adherent, (r->>'montant')::numeric, 'paye',
      null, null, nullif(r->>'changement_id', '')::uuid, nullif(r->>'note', ''), current_date, now()
    )
    on conflict (id) do nothing;
  end loop;

  -- État du dossier + arrêt des relances (panier J+1/J+3 ET dossier sans paiement).
  -- Dans tous les cas : intentions Stripe effacées (ancien lien de paiement mort).
  if p_passer_especes then
    update public.adherents set
      mode_paiement = 'especes', nb_echeances = 1, statut_paiement = 'en_attente',
      prochaine_echeance = null, stripe_payment_intent_id = null, stripe_setup_intent_id = null,
      derniere_erreur_stripe = null, derniere_erreur_code = null,
      relance_panier_envoyee_at = coalesce(relance_panier_envoyee_at, now()),
      relance_panier_2_envoyee_at = coalesce(relance_panier_2_envoyee_at, now()),
      relance_dossier_1_at = coalesce(relance_dossier_1_at, now()),
      relance_dossier_2_at = coalesce(relance_dossier_2_at, now())
    where id = p_adherent;
  else
    update public.adherents set
      statut_paiement = 'en_attente',
      stripe_payment_intent_id = null, stripe_setup_intent_id = null,
      derniere_erreur_stripe = null, derniere_erreur_code = null,
      relance_panier_envoyee_at = coalesce(relance_panier_envoyee_at, now()),
      relance_panier_2_envoyee_at = coalesce(relance_panier_2_envoyee_at, now()),
      relance_dossier_1_at = coalesce(relance_dossier_1_at, now()),
      relance_dossier_2_at = coalesce(relance_dossier_2_at, now())
    where id = p_adherent;
  end if;

  return jsonb_build_object('deja', false);
end;
$$;

revoke execute on function public.encaisser_a_finaliser(uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.encaisser_a_finaliser(uuid, jsonb, boolean) to service_role;

commit;

notify pgrst, 'reload schema';
