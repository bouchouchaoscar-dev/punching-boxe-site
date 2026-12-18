import { NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseConfigured } from "@/lib/supabase";
import { apresCreationDossier } from "@/lib/presence-server";
import { signerDocsAdherents } from "@/lib/storage-url";
import {
  buildAdherentInsert,
  validatePayload,
  clientIp,
  trouverDossierDoublon,
  OPTIONAL_DOC_COLUMNS,
  type InscriptionPayload,
} from "@/lib/inscription";
import { envoyerMailsInscription, chargerEncaisseEspecesParDossier } from "@/lib/payments";
import { remiseFamilleActive } from "@/lib/pricing";
import {
  analyserFoyer,
  appliquerMerges,
  rattachementsRenseignes,
} from "@/lib/foyer-server";
import { resoudreDocs } from "@/lib/pdf/generer-server";
import { chargerSupplementsParDossier, chargerSupplementsTotalParDossier } from "@/lib/changement-formule-server";
import { getAuthUser } from "@/lib/auth-server";
import { isAdminRequest } from "@/lib/admin-guard";
import { estJuin, saisonCourante, saisonQuiSeTermine } from "@/lib/saison";
import { evaluerAnciennete } from "@/lib/anciennete";

export const runtime = "nodejs";

// POST — création d'un adhérent (utilisé pour le paiement en espèces).
export async function POST(request: Request) {
  if (!isSupabaseConfigured()) {
    return NextResponse.json(
      { error: "Supabase non configuré sur le serveur." },
      { status: 503 },
    );
  }

  // Le dossier est rattaché au compte connecté (titulaire). Pas de session
  // valide → pas de dossier orphelin.
  const user = await getAuthUser(request);
  if (!user) {
    return NextResponse.json(
      { error: "Connexion requise pour vous inscrire." },
      { status: 401 },
    );
  }

  let payload: InscriptionPayload;
  try {
    payload = (await request.json()) as InscriptionPayload;
  } catch {
    return NextResponse.json({ error: "Corps de requête invalide." }, { status: 400 });
  }

  const err = validatePayload(payload);
  if (err) return NextResponse.json({ error: err }, { status: 400 });

  const supabase = getSupabaseAdmin();

  // Remise famille (autorité serveur) : décompte du foyer = membres FINALISÉS/
  // ENGAGÉS (espèces en attente incluses) et NON fermés, union groupés ∪ rattachés.
  const foyerNewId = crypto.randomUUID();
  const analyse = await analyserFoyer(supabase, {
    titulaireId: user.id,
    rattachements: payload.rattachements,
    newId: foyerNewId,
  });
  if (!analyse.ok) {
    const msgFoyer =
      analyse.raison === "introuvable"
        ? "Un membre de famille indiqué n'a pas encore de dossier. Cette personne doit d'abord être inscrite."
        : analyse.raison === "ferme"
          ? "Un membre indiqué a bien été trouvé, mais son inscription a été arrêtée (désinscrit). Il ne peut pas être pris en compte dans la remise familiale."
          : "Plusieurs personnes correspondent à un membre indiqué. Contactez le club pour le rattachement.";
    return NextResponse.json({ error: msgFoyer }, { status: 400 });
  }
  const lienCree = rattachementsRenseignes(payload.rattachements).length > 0;
  const remiseApplicable = remiseFamilleActive(analyse.nbMembres);
  if ((lienCree || remiseApplicable) && payload.attestation_foyer !== true) {
    return NextResponse.json(
      { error: "Attestation du foyer familial requise pour la remise." },
      { status: 400 },
    );
  }
  if (analyse.merges) await appliquerMerges(supabase, analyse.merges);
  const attestationAt =
    (lienCree || remiseApplicable) && payload.attestation_foyer === true
      ? new Date().toISOString()
      : null;

  // Documents signés générés + déposés CÔTÉ SERVEUR (synchrone, garantis avant
  // l'insert, rendu+upload parallélisés). Repli sur les URLs fournies par le
  // client si pas de données (compat). Échec → log, on n'annule pas l'inscription.
  const docs = await resoudreDocs(supabase, payload);

  const payloadAuto = {
    ...payload,
    nb_membres_famille: analyse.nbMembres,
    fiche_inscription_url: docs.ficheUrl,
    reglement_url: docs.reglementUrl,
  };

  // Ancienneté (autorité serveur sur l'adhésion 30€), même pour les espèces.
  const now = new Date();
  const saisonEnCours = !!payloadAuto.saison_en_cours && estJuin(now);
  const saisonInscription = saisonEnCours
    ? saisonQuiSeTermine(now)
    : saisonCourante(now);
  // Une lecture Supabase en échec ne doit JAMAIS conclure « nouveau » (adhésion
  // facturée à tort) → on interrompt proprement avec un message « réessayer ».
  let anc;
  try {
    anc = await evaluerAnciennete(supabase, payload, saisonInscription);
  } catch (e) {
    console.error("Ancienneté (adhérents):", e);
    return NextResponse.json(
      { error: "Impossible de vérifier votre ancienneté pour le moment. Merci de réessayer dans un instant." },
      { status: 503 },
    );
  }
  payloadAuto.nouveau_membre = anc.paieAdhesion; // on n'écoute plus le client

  // Espèces → en_attente ; paiement carte traité via create-payment-intent.
  // titulaire_id = user.id (jamais une valeur fournie par le client).
  // montant_total est recalculé par buildAdherentInsert avec le bon nouveau_membre.
  const record = {
    ...buildAdherentInsert(payloadAuto, "en_attente", user.id),
    ancien_id: anc.ancienId,
    match_a_verifier: anc.ambigu,
    foyer_id: analyse.foyerFinal,
    attestation_foyer_at: attestationAt,
    // Fiche + règlement générés/signés en ligne → AUTO-VALIDÉS + trace.
    fiche_valide: !!docs.ficheUrl,
    reglement_valide: !!docs.reglementUrl,
    fiche_signee_at: docs.ficheUrl ? new Date().toISOString() : null,
    reglement_signee_at: docs.reglementUrl ? new Date().toISOString() : null,
    signature_ip: docs.ficheUrl || docs.reglementUrl ? clientIp(request) : null,
  };

  // GARDE-FOU ANTI-DOUBLON (protection 1) : si ce même enfant est DÉJÀ inscrit
  // par ce compte sur cette saison (rejeu réseau / re-soumission), on renvoie le
  // dossier existant SANS en créer un second ni renvoyer d'erreur.
  const doublon = await trouverDossierDoublon(supabase, {
    titulaire_id: record.titulaire_id,
    saison: record.saison,
    match_key: record.match_key,
    nom: record.nom,
    prenom: record.prenom,
    date_naissance: record.date_naissance,
  });
  if (doublon) {
    return NextResponse.json({ adherent: doublon }, { status: 200 });
  }

  let { data, error } = await supabase
    .from("adherents")
    .insert(record)
    .select()
    .single();

  // Tolérance : si les migrations de validation des documents ne sont pas encore
  // appliquées, on réessaie sans ces colonnes (DEFAULT pris à la création).
  if (error && OPTIONAL_DOC_COLUMNS.some((c) => error!.message.includes(c))) {
    const rest = { ...record } as Record<string, unknown>;
    for (const c of OPTIONAL_DOC_COLUMNS) delete rest[c];
    ({ data, error } = await supabase
      .from("adherents")
      .insert(rest)
      .select()
      .single());
  }

  // Protection 2 (filet ultime) : course perdue → l'index unique (migration 009)
  // rejette le 2e insert (23505). On récupère le dossier existant et on le renvoie
  // comme un succès : l'utilisateur légitime ne voit jamais d'erreur.
  if (error && (error as { code?: string }).code === "23505") {
    const dup = await trouverDossierDoublon(supabase, {
      titulaire_id: record.titulaire_id,
      saison: record.saison,
      match_key: record.match_key,
      nom: record.nom,
      prenom: record.prenom,
      date_naissance: record.date_naissance,
    });
    if (dup) return NextResponse.json({ adherent: dup }, { status: 200 });
  }

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // [022] Rattache les essais de la personne au dossier (triplet) + reprend la
  // provenance d'un essai si non saisie. Best-effort (ne casse pas l'inscription).
  await apresCreationDossier(
    supabase,
    { id: data.id, nom: data.nom, prenom: data.prenom, date_naissance: data.date_naissance },
    !!record.provenance,
  );

  // Emails d'inscription (best-effort, n'interrompent pas la réponse).
  // Exactly-once via claim atomique (protège aussi d'une double soumission).
  await envoyerMailsInscription(data.id, { ...record, adherentId: data.id });

  return NextResponse.json({ adherent: data }, { status: 201 });
}

// GET — liste des adhérents (dashboard admin).
export async function GET(request: Request) {
  // Lecture réservée à l'admin : renvoie TOUTES les données adhérents (PII +
  // montants). FAIL CLOSED — un token non-admin (coach, public) est refusé.
  // Le trombinoscope coach passe par /api/coach/* (données minimales).
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 401 });
  }
  if (!isSupabaseConfigured()) {
    return NextResponse.json({ adherents: [] });
  }
  const { searchParams } = new URL(request.url);
  const saison = searchParams.get("saison");

  const supabase = getSupabaseAdmin();
  let query = supabase
    .from("adherents")
    .select("*")
    .order("created_at", { ascending: false });

  if (saison) query = query.eq("saison", saison);

  const { data, error } = await query;
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  // Photos + documents renvoyés en URLs SIGNÉES (bucket privé cible) — 1 appel
  // batch pour toute la liste. Fail-closed : champ non signable → null.
  const adherents = await signerDocsAdherents(data ?? []);
  // [018] Supplément de changement de formule non soldé par dossier → compte dans
  // le « dû » du tableau de bord (indépendamment de la cotisation). [020] = RESTE dû.
  try {
    const ids = (adherents as { id: string }[]).map((a) => a.id);
    const sup = await chargerSupplementsParDossier(getSupabaseAdmin(), ids);
    const supTotal = await chargerSupplementsTotalParDossier(getSupabaseAdmin(), ids);
    for (const a of adherents as Record<string, unknown>[]) {
      const s = sup.get(a.id as string);
      a.supplement_du = s ? s.reste : 0;
      // [025] Total des suppléments actifs (payés inclus) → total dérivé affiché.
      a.supplements_total = supTotal.get(a.id as string) ?? 0;
    }
  } catch {
    /* table 018 absente → pas de supplément (rien ne casse) */
  }
  // [020] Reste dû en ESPÈCES de la cotisation (montant_total - déjà encaissé) →
  // le tableau de bord compte le RESTE, pas le montant initial.
  try {
    const ids = (adherents as { id: string }[]).map((a) => a.id);
    const enc = await chargerEncaisseEspecesParDossier(getSupabaseAdmin(), ids);
    for (const a of adherents as Record<string, unknown>[]) {
      const encaisse = enc.get(a.id as string) ?? 0;
      a.reste_du_especes = Math.max(0, Math.round((Number(a.montant_total || 0) - encaisse) * 100) / 100);
    }
  } catch {
    /* colonnes 020 absentes → reste = montant_total (comportement actuel) */
  }
  return NextResponse.json({ adherents });
}
