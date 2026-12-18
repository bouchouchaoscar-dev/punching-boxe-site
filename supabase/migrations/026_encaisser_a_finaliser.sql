-- 026 — Encaisser des espèces sur un dossier « paiement à finaliser » (carte choisie
-- ou aucun mode, rien encaissé). Enregistre le versement espèces, invalide les
-- placeholders d'échéance carte et met le dossier dans le bon état, ATOMIQUEMENT
-- (tout ou rien). L'invalidation Stripe (annulation du PaymentIntent 1x / SetupIntent)
-- est faite AVANT côté serveur ; la fonction ne fait qu'écrire en base.
--
-- Idempotence : le versement a un id client (clé primaire paiements) — un double-clic
-- ne crée jamais deux versements (on détecte l'existence et on ne rejoue pas).
-- Les relances « paiement non finalisé » (panier J+1/J+3) sont claim-fermées ici.
-- recalculerEtatPaiement reste le SEUL écrivain des statuts dérivés (appelé après).

begin;

create or replace function public.encaisser_a_finaliser(
  p_adherent        uuid,
  p_versement       jsonb,    -- {id, montant, note}
  p_passer_especes  boolean   -- true : reste réglé en espèces / soldé → mode especes ;
                              -- false : reste réglé par carte → on garde le mode carte
) returns jsonb
language plpgsql
as $$
declare v_vid uuid := (p_versement->>'id')::uuid;
begin
  -- Idempotence : versement déjà enregistré (rejeu / double-clic) → on ne refait rien.
  if exists (select 1 from public.paiements where id = v_vid) then
    return jsonb_build_object('deja', true);
  end if;

  -- Invalide les placeholders d'échéance carte NON PAYÉS (ligne 1x en_attente avec PI,
  -- ou toute ligne carte non réglée) ; CONSERVE les versements espèces (numéro null,
  -- sans carte, payés).
  delete from public.paiements
    where adherent_id = p_adherent
      and statut <> 'paye'
      and (numero_echeance is not null or stripe_payment_intent_id is not null);

  -- Enregistre le versement espèces (ligne paiements : numéro null, sans carte, payé).
  insert into public.paiements
    (id, adherent_id, montant, statut, numero_echeance, stripe_payment_intent_id, changement_id, note, date_prevue, date_paiement)
  values (
    v_vid, p_adherent, (p_versement->>'montant')::numeric, 'paye',
    null, null, null, nullif(p_versement->>'note', ''), current_date, now()
  )
  on conflict (id) do nothing;

  -- État du dossier. Dans les deux cas : on efface les intentions Stripe en suspens
  -- (l'ancien lien de paiement devient inutilisable) et on ferme les relances panier.
  if p_passer_especes then
    update public.adherents set
      mode_paiement = 'especes', nb_echeances = 1, statut_paiement = 'en_attente',
      prochaine_echeance = null, stripe_payment_intent_id = null, stripe_setup_intent_id = null,
      derniere_erreur_stripe = null, derniere_erreur_code = null,
      relance_panier_envoyee_at = coalesce(relance_panier_envoyee_at, now()),
      relance_panier_2_envoyee_at = coalesce(relance_panier_2_envoyee_at, now())
    where id = p_adherent;
  else
    -- Reste par carte : le dossier garde son mode carte, l'adhérent finalisera le
    -- RESTE depuis son espace (montant recalculé serveur = total − espèces).
    update public.adherents set
      statut_paiement = 'en_attente',
      stripe_payment_intent_id = null, stripe_setup_intent_id = null,
      derniere_erreur_stripe = null, derniere_erreur_code = null,
      relance_panier_envoyee_at = coalesce(relance_panier_envoyee_at, now()),
      relance_panier_2_envoyee_at = coalesce(relance_panier_2_envoyee_at, now())
    where id = p_adherent;
  end if;

  return jsonb_build_object('deja', false);
end;
$$;

-- Sécurité : fonction réservée au serveur.
revoke execute on function public.encaisser_a_finaliser(uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.encaisser_a_finaliser(uuid, jsonb, boolean) to service_role;

commit;

notify pgrst, 'reload schema';
