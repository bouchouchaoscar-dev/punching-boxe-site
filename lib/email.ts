import { Resend } from "resend";
import { CLUB, SITE_URL, HORAIRES, SALLES } from "./constants";
import { unsubscribeUrl } from "./unsubscribe";
import { formaterPrenom, formaterNom } from "./noms";
import { euro, formuleLabel, type ModePaiement, type PackageType } from "./pricing";
import { formatDateFr } from "./tarifs";
import { familleEchec } from "./stripe-erreurs";
import { planningActif } from "./planning";
import { mailRelanceEssai } from "./presence";
import { mailRelanceChangement } from "./changement-formule";
import { mailRelanceDossier, type EtatRelance } from "./relance-dossier";
import { siteUrl } from "./site-url";

let resend: Resend | null = null;
function getResend(): Resend | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.warn("Email non envoyé : RESEND_API_KEY manquant.");
    return null;
  }
  if (!resend) resend = new Resend(key);
  return resend;
}

// Expéditeur. Par défaut le domaine de TEST Resend (fonctionne avec n'importe
// quelle clé API, sans vérification de domaine). En production avec un domaine
// vérifié, définir RESEND_FROM="<Nom du club> <contact@domaine>".
const FROM =
  process.env.RESEND_FROM || `${CLUB.nomCourt} <onboarding@resend.dev>`;
const ADMIN_TO = process.env.ADMIN_NOTIFY_EMAIL || CLUB.email;
// Reply-To des mails ADHÉRENTS : une réponse de l'adhérent arrive dans la boîte
// du club (consultée par l'admin). From = club, Reply-To = même adresse club.
const REPLY_TO = CLUB.email;

// Orange EXACT du logo (échantillonné sur public/logo/logo.png), pour que le
// "BOXE" du bandeau et les CTA matchent parfaitement le logo rond. Une seule
// teinte d'orange dans tout l'email.
const ORANGE = "#F84800";

const MODE_LABEL: Record<ModePaiement, string> = {
  stripe_1x: "Carte — 1 fois",
  stripe_2x: "Carte — 2 fois",
  stripe_3x: "Carte — 3 fois",
  stripe_4x: "Carte — 4 fois",
  especes: "Espèces (au prochain cours)",
};

export type Echeance = { numero: number; date: string; montant: number };

type MailData = {
  prenom: string;
  nom: string;
  email: string;
  type_adherent: string;
  package?: PackageType | null;
  option_prepa_physique?: boolean;
  montant_total: number;
  mode_paiement: ModePaiement;
  adherentId?: string;
  echeances?: Echeance[];
};

function wrap(inner: string) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#0a0a0a">
    <div style="background:#0a0a0a;padding:22px 24px;text-align:center">
      <img src="${SITE_URL}/logo/logo.png" alt="${CLUB.nomCourt}" width="56" height="56" style="display:block;margin:0 auto 10px;width:56px;height:56px;border-radius:9999px;object-fit:cover" />
      <span style="color:#fff;font-weight:800;text-transform:uppercase;letter-spacing:1px;font-size:18px">${CLUB.wordmark.avant} <span style="color:${ORANGE}">${CLUB.wordmark.accent}</span></span>
    </div>
    <div style="padding:28px 24px">${inner}</div>
    <div style="background:#fafafa;padding:18px 24px;font-size:12px;color:#666;text-align:center">
      ${CLUB.nom}<br/>${CLUB.telephone} · ${CLUB.email}<br/>${CLUB.adresse}
    </div>
  </div>`;
}

function button(href: string, label: string) {
  return `<a href="${href}" style="display:inline-block;background:${ORANGE};color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:700;margin-top:6px">${label}</a>`;
}

function tableEcheances(echeances: Echeance[]) {
  const lignes = echeances
    .map(
      (e) =>
        `<tr>
          <td style="padding:6px 8px;border-bottom:1px solid #eee">Échéance ${e.numero}${e.numero === 1 ? " (aujourd'hui)" : ""}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee">${formatDateFr(e.date)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;font-weight:700">${euro(e.montant)}</td>
        </tr>`,
    )
    .join("");
  return `<table style="width:100%;border-collapse:collapse;font-size:13px;margin:8px 0">
    <thead><tr style="color:#888;text-transform:uppercase;font-size:11px">
      <th style="text-align:left;padding:4px 8px">Échéance</th>
      <th style="text-align:left;padding:4px 8px">Date</th>
      <th style="text-align:right;padding:4px 8px">Montant</th>
    </tr></thead>
    <tbody>${lignes}</tbody>
  </table>`;
}

function blocHoraires() {
  const lignes = HORAIRES.map(
    (h) =>
      `<li style="margin:2px 0"><strong>${h.jour}</strong> ${h.heure} — ${h.cours} (${h.public})</li>`,
  ).join("");
  return `<p style="margin:18px 0 6px;font-weight:700">Les horaires des cours</p>
    <ul style="margin:0;padding-left:18px;color:#444;font-size:13px;line-height:1.5">${lignes}</ul>`;
}

function blocSalles() {
  const lignes = SALLES.map(
    (s) =>
      `<li style="margin:2px 0"><strong>${s.nom}</strong> — ${s.adresse}, ${s.ville}</li>`,
  ).join("");
  return `<p style="margin:18px 0 6px;font-weight:700">Nos salles</p>
    <ul style="margin:0;padding-left:18px;color:#444;font-size:13px;line-height:1.5">${lignes}</ul>`;
}

/** 0 — Email de bienvenue à la création du compte (espace adhérent). */
export async function sendAccountWelcome(d: { email: string }) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Bienvenue sur votre espace adhérent 🥊</h1>
    <p style="line-height:1.6;color:#444">Bonjour,</p>
    <p style="line-height:1.6;color:#444">Votre espace adhérent <strong>${CLUB.nom}</strong> a bien été créé.</p>
    <p style="line-height:1.6;color:#444">Vous pouvez maintenant compléter votre inscription en ligne :</p>
    <p style="margin:6px 0 18px">${button(`${SITE_URL}/inscription`, "Compléter mon inscription")}</p>
    <p style="line-height:1.6;color:#444">À bientôt à la salle !<br/>Pascal et l'équipe du Punching Boxe<br/>${CLUB.telephone} · ${CLUB.email}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Bienvenue sur votre espace adhérent 🥊",
    html,
  });
}

/** 0 bis — Dossier ouvert par l'admin : invitation à activer son espace pour le
 *  consulter et le finaliser. Le lien mène à l'écran « définir mon mot de passe »
 *  (flux reset-password). JAMAIS de mot de passe en clair. */
export async function sendActivationDossier(d: {
  prenom: string;
  email: string;
  lien: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const salut = d.prenom?.trim()
    ? `Bonjour ${formaterPrenom(d.prenom)},`
    : "Bonjour,";

  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Votre dossier d'inscription est ouvert 🥊</h1>
    <p style="line-height:1.6;color:#444">${salut}</p>
    <p style="line-height:1.6;color:#444">Un dossier d'inscription a été ouvert à votre nom au <strong>${CLUB.nom}</strong>. Activez votre espace adhérent pour le consulter, le compléter et le finaliser.</p>
    <p style="margin:6px 0 18px">${button(d.lien, "Activer mon espace")}</p>
    <p style="line-height:1.6;color:#888;font-size:13px">Ce lien vous permet de définir votre mot de passe. Il est personnel ; si vous pensez recevoir cet email par erreur, ignorez-le simplement.</p>
    <p style="line-height:1.6;color:#444">À bientôt à la salle !<br/>Pascal et l'équipe du ${CLUB.nomCourt}<br/>${CLUB.telephone} · ${CLUB.email}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: `Activez votre espace adhérent — ${CLUB.nomCourt}`,
    html,
  });
}

/** 0 ter — Demande de re-signature d'un ou des documents (fiche / règlement)
 *  suite à une correction du dossier. Le lien est un token HMAC scopé + expirable
 *  (cf. lib/resignature-link.ts). Envoyé à l'email du compte titulaire. */
export async function sendDemandeResignature(d: {
  prenom: string;
  email: string;
  docs: ("fiche" | "reglement")[];
  lien: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const salut = d.prenom?.trim() ? `Bonjour ${formaterPrenom(d.prenom)},` : "Bonjour,";
  const libelle = d.docs
    .map((doc) =>
      doc === "fiche" ? "la fiche d'inscription" : "le règlement intérieur",
    )
    .join(" et ");

  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Une re-signature vous est demandée 🖊️</h1>
    <p style="line-height:1.6;color:#444">${salut}</p>
    <p style="line-height:1.6;color:#444">Une correction a été apportée à votre dossier au <strong>${CLUB.nom}</strong>. Pour que vos documents restent à jour, nous vous invitons à re-signer <strong>${libelle}</strong>.</p>
    <p style="line-height:1.6;color:#444">C'est rapide : cliquez ci-dessous, vérifiez le document corrigé, puis signez directement à l'écran.</p>
    <p style="margin:6px 0 18px">${button(d.lien, "Re-signer mes documents")}</p>
    <p style="line-height:1.6;color:#888;font-size:13px">Ce lien est personnel et valable 7 jours. Si vous pensez recevoir cet email par erreur, ignorez-le simplement.</p>
    <p style="line-height:1.6;color:#444">Merci,<br/>Pascal et l'équipe du ${CLUB.nomCourt}<br/>${CLUB.telephone} · ${CLUB.email}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: `Re-signature de vos documents — ${CLUB.nomCourt}`,
    html,
  });
}

/** 0 quater — Confirmation à l'adhérent/parent qu'UN document a bien été
 *  re-signé et mis à jour. Message spécifique au document (pas « tout est à
 *  jour ») pour rester juste quand plusieurs docs sont demandés. */
export async function sendReSignatureConfirmationAdherent(d: {
  prenom: string;
  email: string;
  docLabel: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const salut = d.prenom?.trim() ? `Bonjour ${formaterPrenom(d.prenom)},` : "Bonjour,";
  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Document mis à jour ✅</h1>
    <p style="line-height:1.6;color:#444">${salut}</p>
    <p style="line-height:1.6;color:#444">Merci : <strong>${d.docLabel}</strong> a bien été mis à jour et signé. La version à jour est disponible dans votre espace adhérent.</p>
    <p style="margin:6px 0 18px">${button(`${SITE_URL}/mon-espace`, "Accéder à mon espace")}</p>
    <p style="line-height:1.6;color:#444">À bientôt à la salle !<br/>Pascal et l'équipe du ${CLUB.nomCourt}<br/>${CLUB.telephone} · ${CLUB.email}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: `${d.docLabel} mis à jour — ${CLUB.nomCourt}`,
    html,
  });
}

/** 0 quinquies — Notifie l'admin qu'une re-signature demandée a été effectuée. */
export async function sendReSignatureConfirmationAdmin(d: {
  prenom: string;
  nom: string;
  docLabel: string;
  date: string;
  adherentId?: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const lien = d.adherentId
    ? `${SITE_URL}/admin/adherents/${d.adherentId}`
    : `${SITE_URL}/admin/adherents`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Re-signature effectuée ✅</h1>
    <div style="border:1px solid #eee;border-radius:12px;padding:16px;margin:14px 0">
      <p style="margin:4px 0"><strong>${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}</strong></p>
      <p style="margin:4px 0"><strong>Document :</strong> ${d.docLabel}</p>
      <p style="margin:4px 0"><strong>Re-signé le :</strong> ${d.date}</p>
    </div>
    ${button(lien, "Voir la fiche adhérent")}
  `);

  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    subject: `Re-signature ${d.docLabel} — ${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`,
    html,
  });
}

/** 0 bis — Relance « panier abandonné » : dossier carte créé mais paiement
 *  jamais finalisé (24h+). Lien direct vers la reprise du paiement. Envoyé une
 *  seule fois (flag relance_panier_envoyee_at géré par l'appelant). */
export async function sendRelancePanier(d: {
  prenom: string;
  email: string;
  adherentId: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Finalisez votre inscription 🥊</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">Votre inscription au <strong>${CLUB.nom}</strong> a bien été commencée, mais votre paiement n'a pas été finalisé. Votre place n'est donc pas encore confirmée.</p>
    <p style="line-height:1.6;color:#444">Il ne reste qu'une étape : régler en ligne en quelques secondes (carte ou paiement en plusieurs fois).</p>
    <p style="margin:6px 0 18px">${button(`${SITE_URL}/inscription/finaliser/${d.adherentId}`, "Finaliser mon paiement")}</p>
    <p style="line-height:1.6;color:#666;font-size:13px">Vous pouvez aussi régler en espèces auprès du professeur lors de votre prochain cours. Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Finalisez votre inscription au Punching Boxe 🥊",
    html,
  });
}

/** 0 bis — DERNIÈRE relance « panier abandonné » (J+3). Ton plus direct : c'est
 *  le dernier rappel automatique. Même en-tête et même deep-link que
 *  sendRelancePanier (couvre 1x + fractionné). Après cet envoi, aucune relance
 *  auto supplémentaire (le relais est le bouton admin + téléphone). */
export async function sendRelancePanier2(d: {
  prenom: string;
  email: string;
  adherentId: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Dernier rappel 🥊</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">Votre inscription au <strong>${CLUB.nom}</strong> n'est toujours pas finalisée. Tant que le paiement n'est pas réglé, votre place n'est pas confirmée.</p>
    <p style="line-height:1.6;color:#444">C'est notre dernier rappel automatique. Le règlement prend quelques secondes (carte ou paiement en plusieurs fois).</p>
    <p style="margin:6px 0 18px">${button(`${SITE_URL}/inscription/finaliser/${d.adherentId}`, "Finaliser mon paiement")}</p>
    <p style="line-height:1.6;color:#666;font-size:13px">Vous pouvez aussi régler en espèces auprès du professeur lors de votre prochain cours. Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Dernier rappel : votre inscription n'est pas finalisée",
    html,
  });
}

/** 0 ter — Relance « compte sans inscription » : espace créé mais aucun dossier
 *  démarré (24h+). Envoyé une seule fois (table relances_compte gère le flag). */
export async function sendCommencerInscription(d: {
  prenom: string;
  email: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const salut = d.prenom?.trim() ? `Bonjour ${formaterPrenom(d.prenom)},` : "Bonjour,";
  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Votre espace est prêt 🥊</h1>
    <p style="line-height:1.6;color:#444">${salut}</p>
    <p style="line-height:1.6;color:#444">Votre espace adhérent est créé, il ne reste plus qu'à démarrer votre inscription ! Cela prend moins de 5 minutes, tout se fait en ligne.</p>
    <p style="margin:6px 0 18px">${button(`${SITE_URL}/inscription`, "Commencer mon inscription")}</p>
    <p style="line-height:1.6;color:#666;font-size:13px">Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "🥊 Votre espace est prêt — plus qu'une étape !",
    html,
  });
}

/** 1 — Email de confirmation à l'adhérent (espèces ou carte). */
export async function sendAdherentConfirmation(d: MailData) {
  const client = getResend();
  if (!client) return { skipped: true };

  const especes = d.mode_paiement === "especes";
  const fractionne = (d.echeances?.length ?? 0) > 1;

  const html = wrap(`
    <h1 style="font-size:22px;margin:0 0 8px">Bonjour ${formaterPrenom(d.prenom)},</h1>
    <p style="line-height:1.6;color:#444">Votre inscription au <strong>${CLUB.nom}</strong> est confirmée.</p>
    <div style="border:1px solid #eee;border-radius:12px;padding:16px;margin:18px 0">
      <p style="margin:4px 0"><strong>Formule :</strong> ${formuleLabel(d.package, d.option_prepa_physique)}</p>
      <p style="margin:4px 0"><strong>Montant :</strong> ${euro(d.montant_total)}</p>
      <p style="margin:4px 0"><strong>Mode de paiement :</strong> ${MODE_LABEL[d.mode_paiement]}</p>
    </div>
    ${fractionne ? `<p style="line-height:1.6;color:#444"><strong>Vos échéances :</strong></p>${tableEcheances(d.echeances!)}` : ""}
    ${
      especes
        ? `<p style="line-height:1.6;color:#444">Pensez à régler auprès du professeur lors de votre prochain cours.</p>`
        : ""
    }
    <p style="line-height:1.6;color:#444">Votre dossier est en cours de validation. Connectez-vous à votre espace personnel pour suivre son avancement.</p>
    <p style="margin:6px 0 18px">${button(`${SITE_URL}/mon-espace`, "Accéder à mon espace")}</p>
    ${blocHoraires()}
    ${blocSalles()}
    <p style="margin-top:18px;font-weight:700;color:${ORANGE}">À bientôt à la salle ! 🥊</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Bienvenue au Punching Boxe 🥊",
    html,
  });
}

/** 2 — Email de notification à Pascal (nouvelle inscription). */
export async function sendAdminNotification(d: MailData) {
  const client = getResend();
  if (!client) return { skipped: true };

  const lien = d.adherentId
    ? `${SITE_URL}/admin/adherents/${d.adherentId}`
    : `${SITE_URL}/admin/adherents`;

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Nouvelle inscription 🥊</h1>
    <div style="border:1px solid #eee;border-radius:12px;padding:16px;margin:14px 0">
      <p style="margin:4px 0"><strong>${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}</strong></p>
      <p style="margin:4px 0">${d.email}</p>
      <p style="margin:4px 0"><strong>Formule :</strong> ${formuleLabel(d.package, d.option_prepa_physique)}</p>
      <p style="margin:4px 0"><strong>Montant total :</strong> ${euro(d.montant_total)}</p>
      <p style="margin:4px 0"><strong>Mode de paiement :</strong> ${MODE_LABEL[d.mode_paiement]}</p>
    </div>
    ${button(lien, "Voir la fiche adhérent")}
  `);

  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    subject: `Nouvelle inscription — ${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`,
    html,
  });
}

/**
 * 2bis — [Planning] Email TRANSACTIONNEL au prof positionné sur un cours pour une
 * semaine donnée. Gabarit du club (wrap) SANS pied de désinscription (ce n'est
 * pas une campagne). Renvoie { skipped: true } si Resend n'est pas configuré ou
 * si le prof n'a pas d'email (jamais d'erreur : l'affectation reste valide).
 */
export async function sendProfNotification(d: {
  email?: string | null;
  prenomProf?: string | null;
  coursLibelle: string;
  jour: string; // "Lundi"
  horaire: string; // "19:00 – 20:30"
  salle?: string | null;
  ville?: string | null;
  semaineISO: string; // lundi de la semaine (ISO)
}) {
  const email = (d.email || "").trim();
  if (!email) return { skipped: true as const };
  const client = getResend();
  if (!client) return { skipped: true as const };

  const bonjour = d.prenomProf ? `Bonjour ${formaterPrenom(d.prenomProf)},` : "Bonjour,";
  const lieu = [d.salle, d.ville].filter(Boolean).join(" · ");
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Vous êtes positionné sur un cours 🥊</h1>
    <p style="line-height:1.6;color:#444">${bonjour}</p>
    <p style="line-height:1.6;color:#444">Vous encadrez le cours suivant pour la semaine du <strong>${formatDateFr(d.semaineISO)}</strong> :</p>
    <div style="border:1px solid #eee;border-radius:12px;padding:16px;margin:14px 0">
      <p style="margin:4px 0"><strong>${d.coursLibelle}</strong></p>
      <p style="margin:4px 0"><strong>${d.jour}</strong> · ${d.horaire}</p>
      ${lieu ? `<p style="margin:4px 0">${lieu}</p>` : ""}
    </div>
    <p style="line-height:1.6;color:#444">Merci, et à bientôt à la salle !</p>
  `);

  return client.emails.send({
    from: FROM,
    to: email,
    replyTo: REPLY_TO,
    subject: `Cours du ${d.jour} — semaine du ${formatDateFr(d.semaineISO)}`,
    html,
  });
}

/**
 * 2ter — [Planning] Envoi GROUPÉ du planning de la semaine à un prof. Gabarit du
 * club (wrap), transactionnel. Les lignes sont déjà mises en forme par l'appelant
 * (jour + date + horaire + libellé + salle). Ton simple, phrases courtes.
 */
export async function sendPlanningProf(d: {
  email?: string | null;
  prenomProf?: string | null;
  subject: string; // objet, calculé par l'appelant selon le contenu
  titre: string; // en-tête du mail ("Mise à jour de votre planning" / …)
  semaineLabel: string; // "3 mars 2026"
  semaineISO?: string; // lundi ISO (ex. "2026-09-28") → lien vers la semaine concernée
  planning: { texte: string; badge?: "nouveau" | "modifie" }[]; // planning complet à jour
  ajoutes?: string[];
  retires?: string[];
  modifies?: { avant: string; apres: string }[];
  plusDeCours?: boolean;
}) {
  const email = (d.email || "").trim();
  if (!email) return { skipped: true as const };
  const client = getResend();
  if (!client) return { skipped: true as const };

  const bonjour = d.prenomProf ? `Bonjour ${formaterPrenom(d.prenomProf)},` : "Bonjour,";
  const badge = (b?: "nouveau" | "modifie") =>
    b === "nouveau"
      ? ` <span style="display:inline-block;margin-left:6px;padding:1px 7px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:11px;font-weight:700">nouveau</span>`
      : b === "modifie"
        ? ` <span style="display:inline-block;margin-left:6px;padding:1px 7px;border-radius:999px;background:#fef3c7;color:#b45309;font-size:11px;font-weight:700">modifié</span>`
        : "";

  const listePlanning = d.planning
    .map((l) => `<li style="margin:4px 0;line-height:1.5;color:#333">${escapeHtml(l.texte)}${badge(l.badge)}</li>`)
    .join("");

  // Section « Changements » (même traitement visuel pour tous les cas).
  const ajoutes = d.ajoutes ?? [];
  const retires = d.retires ?? [];
  const modifies = d.modifies ?? [];
  const changeItems: string[] = [
    ...ajoutes.map(
      (l) =>
        `<li style="margin:6px 0;line-height:1.5"><span style="display:inline-block;padding:1px 7px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:11px;font-weight:700">Cours ajouté</span> <span style="color:#333">${escapeHtml(l)}</span></li>`,
    ),
    ...modifies.map(
      (m) =>
        `<li style="margin:6px 0;line-height:1.5"><span style="display:inline-block;padding:1px 7px;border-radius:999px;background:#fef3c7;color:#b45309;font-size:11px;font-weight:700">Cours modifié</span> <span style="color:#999;text-decoration:line-through">${escapeHtml(m.avant)}</span> <span style="color:#333">→ ${escapeHtml(m.apres)}</span></li>`,
    ),
    ...retires.map(
      (l) =>
        `<li style="margin:6px 0;line-height:1.5"><span style="display:inline-block;padding:1px 7px;border-radius:999px;background:#fee2e2;color:#b91c1c;font-size:11px;font-weight:700">Cours retiré</span> <span style="color:#999;text-decoration:line-through">${escapeHtml(l)}</span></li>`,
    ),
  ];
  const blocChangements =
    changeItems.length > 0
      ? `<p style="margin:18px 0 4px;font-weight:700;color:#0a0a0a">Changements</p>
         <ul style="margin:0;padding-left:18px">${changeItems.join("")}</ul>`
      : "";

  const corps = d.plusDeCours
    ? `<p style="line-height:1.6;color:#444">${bonjour}</p>
       <p style="line-height:1.6;color:#444">Vous n'avez plus de cours cette semaine du <strong>${d.semaineLabel}</strong>.</p>
       ${blocChangements}`
    : `<p style="line-height:1.6;color:#444">${bonjour}</p>
       <p style="line-height:1.6;color:#444">Voici votre planning à jour pour la semaine du <strong>${d.semaineLabel}</strong> :</p>
       <ul style="margin:8px 0;padding-left:18px">${listePlanning}</ul>
       ${blocChangements}`;

  // Lien vers le planning complet (vue coach lecture seule) sur la SEMAINE
  // concernée (?semaine=lundi). Non connecté → login (le paramètre est conservé
  // via ?next=). Semaine absente → comportement actuel (semaine en cours).
  const urlPlanning = d.semaineISO
    ? `${SITE_URL}/admin/planning?semaine=${encodeURIComponent(d.semaineISO)}`
    : `${SITE_URL}/admin/planning`;
  const lienPlanning = planningActif()
    ? `<p style="margin:14px 0 4px">${button(urlPlanning, "Voir le planning complet")}</p>`
    : "";
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">${escapeHtml(d.titre)} 🥊</h1>
    ${corps}
    ${lienPlanning}
    <p style="line-height:1.6;color:#444;margin-top:14px">À bientôt à la salle !<br/>Sportivement,<br/>L'équipe ${CLUB.nom}</p>
  `);

  return client.emails.send({ from: FROM, to: email, replyTo: REPLY_TO, subject: d.subject, html });
}

/** 3 — Email à l'adhérent : un document a été refusé. */
export async function sendDocumentActionRequired(d: {
  prenom: string;
  email: string;
  docLabel?: string;
  motif?: string | null;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Un document nécessite votre attention</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">Un document de votre dossier d'inscription a été refusé.</p>
    <div style="border:1px solid #f0d4c4;background:#fff5ee;border-radius:12px;padding:14px;margin:14px 0;color:#b1480f">
      ${d.docLabel ? `<p style="margin:2px 0"><strong>Document :</strong> ${d.docLabel}</p>` : ""}
      ${d.motif ? `<p style="margin:2px 0"><strong>Motif :</strong> ${d.motif}</p>` : ""}
    </div>
    <p style="line-height:1.6;color:#444">Merci de le redéposer au plus vite depuis votre espace personnel pour que nous puissions valider votre dossier.</p>
    <p style="margin:6px 0">${button(`${SITE_URL}/mon-espace`, "Régulariser mon dossier")}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Action requise — Un document nécessite votre attention",
    html,
  });
}

/** 4 — Email à Pascal : un adhérent a (re)déposé un document. */
export async function sendAdminDocReplaced(d: {
  prenom: string;
  nom: string;
  adherentId: string;
  docLabel: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const lien = `${SITE_URL}/admin/adherents/${d.adherentId}`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Document mis à jour 📎</h1>
    <p style="line-height:1.6;color:#444"><strong>${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}</strong> vient de déposer un document : <strong>${d.docLabel}</strong>.</p>
    <p style="line-height:1.6;color:#444">Connectez-vous au dashboard pour le vérifier et valider le dossier.</p>
    ${button(lien, "Voir la fiche adhérent")}
  `);

  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    subject: `Document mis à jour — ${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`,
    html,
  });
}

/** 5 — Email à l'adhérent : un prélèvement a échoué. */
export async function sendPaiementEchec(d: {
  prenom: string;
  email: string;
  montant: number;
  date?: string | null;
  numero?: number | null;
  nbEcheances?: number | null;
  code?: string | null;
  // Rappel J+48h (régularisation toujours en attente) : même corps, wording de
  // rappel dans l'en-tête + l'objet.
  rappel?: boolean;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const ech = d.numero ? ` (échéance n°${d.numero})` : "";
  const prevu = d.date ? ` prévu le <strong>${formatDateFr(d.date)}</strong>` : "";
  const famille = familleEchec(d.code);
  // Dernière échéance → "finaliser", sinon "reprendre".
  const verbe =
    d.numero && d.nbEcheances && d.numero >= d.nbEcheances
      ? "finaliser"
      : "reprendre";

  // Une seule maquette, 3 variantes de texte selon la cause.
  let corps: string;
  if (famille === "provision") {
    // Pas de promesse de représentation automatique : le club ne re-présente
    // pas seul, la reprise se fait depuis l'espace adhérent.
    corps = `
    <p style="line-height:1.6;color:#444">Le prélèvement de <strong>${euro(d.montant)}</strong>${ech}${prevu} n'a pas pu aboutir faute de provision suffisante.</p>
    <p style="line-height:1.6;color:#444">Merci de régulariser votre paiement depuis votre espace adhérent dès que possible.</p>
    <p style="margin:6px 0">${button(`${SITE_URL}/mon-espace`, "Régulariser mon paiement")}</p>`;
  } else if (famille === "carte_morte") {
    corps = `
    <p style="line-height:1.6;color:#444">Le prélèvement de <strong>${euro(d.montant)}</strong>${ech}${prevu} n'a pas pu aboutir : votre carte n'est plus valide.</p>
    <p style="line-height:1.6;color:#444">Connectez-vous pour régulariser avec une nouvelle carte et ${verbe} votre échéancier.</p>
    <p style="margin:6px 0">${button(`${SITE_URL}/mon-espace`, "Régulariser mon paiement")}</p>`;
  } else {
    corps = `
    <p style="line-height:1.6;color:#444">Un prélèvement de <strong>${euro(d.montant)}</strong>${ech}${prevu} n'a pas pu aboutir.</p>
    <p style="line-height:1.6;color:#444">Connectez-vous à votre espace pour régulariser votre situation.</p>
    <p style="margin:6px 0">${button(`${SITE_URL}/mon-espace`, "Régulariser mon paiement")}</p>`;
  }

  const titre = d.rappel
    ? "Rappel : régularisation en attente"
    : "Problème avec votre paiement";
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">${titre}</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    ${d.rappel ? `<p style="line-height:1.6;color:#444">Sauf erreur de notre part, votre paiement n'a pas encore été régularisé.</p>` : ""}
    ${corps}
    <p style="line-height:1.6;color:#666;font-size:13px">Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: d.rappel
      ? "⚠️ Rappel — régularisation en attente"
      : "⚠️ Problème avec votre paiement",
    html,
  });
}

/** Alerte ADMIN (Pascal) à l'échec d'un prélèvement d'échéance. Destinataire =
 *  ADMIN_TO (même source que sendAdminNotification à l'inscription). */
export async function sendAdminEchecPaiement(d: {
  prenom: string;
  nom: string;
  adherentId: string;
  numero?: number | null;
  nbEcheances?: number | null;
  montant: number;
  motif?: string | null;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const ech =
    d.numero != null
      ? `${d.numero}${d.nbEcheances ? `/${d.nbEcheances}` : ""}`
      : "—";
  const lien = `${SITE_URL}/admin/adherents/${d.adherentId}`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Échec de prélèvement</h1>
    <p style="line-height:1.6;color:#444">Un prélèvement d'échéance a échoué pour <strong>${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}</strong>.</p>
    <p style="line-height:1.6;color:#444">Échéance <strong>${ech}</strong> — <strong>${euro(d.montant)}</strong><br/>Motif : ${d.motif ? d.motif : "non précisé"}</p>
    <p style="margin:6px 0 18px">${button(lien, "Ouvrir la fiche adhérent")}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    replyTo: REPLY_TO,
    subject: `⚠️ Échec de prélèvement — ${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`,
    html,
  });
}

/** Alerte ADMIN : passage par le FILET de paiement comptant (1x) — soit un
 *  dossier marqué payé via le webhook, soit un PaymentIntent rejeté (orphelin /
 *  encaissement non confirmé). Rend visible un chemin autrefois silencieux. */
export async function sendAdminAlertePaiement(d: {
  prenom: string;
  nom: string;
  adherentId: string;
  montant: number;
  paymentIntentId: string | null;
  issue: string; // ex. "Marqué payé via le filet…" / "Rejeté — PI orphelin"
}) {
  const client = getResend();
  if (!client) return { skipped: true };
  const lien = `${SITE_URL}/admin/adherents/${d.adherentId}`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Filet paiement comptant (1x)</h1>
    <p style="line-height:1.6;color:#444"><strong>${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}</strong> — <strong>${euro(d.montant)}</strong></p>
    <p style="line-height:1.6;color:#444">Issue : <strong>${d.issue}</strong><br/>PaymentIntent : ${d.paymentIntentId ?? "—"}</p>
    <p style="margin:6px 0 18px">${button(lien, "Ouvrir la fiche adhérent")}</p>
  `);
  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    replyTo: REPLY_TO,
    subject: `⚠️ Filet paiement 1x — ${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`,
    html,
  });
}

// Info club : un adhérent qui avait choisi « espèces » a finalement réglé par
// carte (bascule confirmée). Le dossier quitte le filtre « espèces en attente ».
export async function sendAdminBascule(d: {
  prenom: string;
  nom: string;
  adherentId: string;
  nbEcheances: number;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const fois = d.nbEcheances > 1 ? `en ${d.nbEcheances} fois` : "1x";
  const qui = `${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`;
  const lien = `${SITE_URL}/admin/adherents/${d.adherentId}`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Paiement par carte reçu</h1>
    <p style="line-height:1.6;color:#444"><strong>${qui}</strong> a finalement réglé par carte (${fois}). Plus besoin d'attendre les espèces.</p>
    <p style="margin:6px 0 18px">${button(lien, "Ouvrir la fiche adhérent")}</p>
  `);
  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    replyTo: REPLY_TO,
    subject: `Réglé par carte — ${qui}`,
    html,
  });
}

// [018] Changement de formule — email ADHÉRENT (confirmation chaleureuse / mise à
// jour). Couleurs du club (wrap), siteUrl(), ouverture mineur/majeur, pas de tiret
// long, lien signature/paiement selon ce qui reste.
export async function sendChangementFormuleAdherent(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  ancienneFormule?: string | null;
  nouvelleFormule: string;
  montantEuros: number;
  mode: "a_regler" | "carte" | "especes" | "offert" | "remboursement" | null;
  // Phrases adaptatives décrivant le VRAI changement de disciplines (ajout/retrait),
  // calculées en amont (diffDisciplines). Jamais de liste en dur ici.
  phrases?: string[];
  signatureRequise: boolean;
  lienSigner?: string | null;
  lienPayer?: string | null;
  parAdmin?: boolean;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const base = siteUrl() ?? SITE_URL;
  const salutation = d.mineur ? "Bonjour," : `Bonjour ${d.prenom},`;
  const titre = d.parAdmin ? "Votre formule a été mise à jour" : "Votre nouvelle formule, c'est parti !";
  const corps: string[] = [];
  if (d.ancienneFormule) {
    corps.push(`Votre formule passe de <strong>${escapeHtml(d.ancienneFormule)}</strong> à <strong>${escapeHtml(d.nouvelleFormule)}</strong>.`);
  } else {
    corps.push(`Votre formule est désormais <strong>${escapeHtml(d.nouvelleFormule)}</strong>.`);
  }
  // Ce que l'adhérent gagne / perd réellement (disciplines), jamais supposé.
  for (const p of d.phrases ?? []) corps.push(escapeHtml(p));
  // Message adapté : quand c'est à l'adhérent de choisir ('a_regler'), on ne lui
  // impose PAS de mode — il choisit carte ou espèces depuis son espace.
  if (d.mode === "offert") corps.push("Ce changement vous est offert par le club.");
  else if (d.mode === "remboursement" && d.montantEuros > 0) corps.push(`Un remboursement de ${euro(d.montantEuros)} est prévu.`);
  else if (d.mode === "a_regler" && d.montantEuros > 0) corps.push(`Il reste un supplément de ${euro(d.montantEuros)} à régler. Choisissez votre mode de paiement (carte ou espèces) depuis votre espace.`);
  else if (d.montantEuros > 0 && d.mode === "especes") corps.push(`Supplément : ${euro(d.montantEuros)}, à régler en espèces au prochain cours.`);
  else if (d.montantEuros > 0 && d.mode === "carte") corps.push(`Supplément réglé par carte : ${euro(d.montantEuros)}. Merci !`);

  const paras = corps.map((p) => `<p style="line-height:1.6;color:#444">${p}</p>`).join("");
  const actions: string[] = [];
  // Supplément à régler par l'adhérent → bouton vers l'espace (il y choisit le mode).
  if (d.mode === "a_regler" && d.montantEuros > 0) actions.push(button(d.lienPayer ?? `${base}/mon-espace`, "Régler le supplément"));
  else if (d.lienPayer) actions.push(button(d.lienPayer, "Régler le supplément"));
  if (d.signatureRequise && d.lienSigner) actions.push(button(d.lienSigner, "Signer ma fiche actualisée"));
  else if (d.signatureRequise) actions.push(button(`${base}/mon-espace`, "Signer ma fiche actualisée"));
  const boutons = actions.length ? `<p style="margin:10px 0 18px">${actions.join("&nbsp;&nbsp;")}</p>` : "";

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${titre} 🥊</h1>
    <p style="line-height:1.6;color:#444">${salutation}</p>
    ${paras}
    ${boutons}
    <p style="line-height:1.6;color:#444;margin-top:12px">À très bientôt au club,<br/>L'équipe ${CLUB.nomCourt}</p>
    <p style="font-size:12px;color:#999;margin-top:22px"><a href="${unsubscribeUrl(d.email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a></p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: titre, html });
}

// [018] Changement de formule — notification ADMIN (systématique).
export async function sendChangementFormuleAdmin(d: {
  prenom: string;
  nom: string;
  adherentId: string;
  nouvelleFormule: string;
  montantEuros: number;
  mode: "a_regler" | "carte" | "especes" | "offert" | "remboursement_carte" | "remboursement_hors_ligne" | null;
  source: "adherent" | "admin";
  // Résumé court du vrai changement de disciplines (ex. « + boxe française, − savate »).
  resumeDisciplines?: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const qui = `${formaterPrenom(d.prenom)} ${formaterNom(d.nom)}`;
  const lien = `${SITE_URL}/admin/adherents/${d.adherentId}`;
  const resume = d.resumeDisciplines ? ` <em style="color:#666">(${escapeHtml(d.resumeDisciplines)})</em>` : "";
  const detail =
    d.mode === "a_regler" ? `supplément ${euro(d.montantEuros)} à régler par l'adhérent (carte ou espèces)`
    : d.mode === "carte" ? `supplément ${euro(d.montantEuros)} par carte`
    : d.mode === "especes" ? `supplément ${euro(d.montantEuros)} en espèces`
    : d.mode === "offert" ? "offert"
    : d.mode?.startsWith("remboursement") ? `remboursement ${euro(d.montantEuros)}`
    : "sans montant";
  const intro = d.source === "adherent"
    ? `<strong>${qui}</strong> a ajouté la prépa physique`
    : `Formule mise à jour pour <strong>${qui}</strong>`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Changement de formule</h1>
    <p style="line-height:1.6;color:#444">${intro} → <strong>${escapeHtml(d.nouvelleFormule)}</strong>${resume} (${detail}).</p>
    <p style="margin:6px 0 18px">${button(lien, "Ouvrir la fiche adhérent")}</p>
  `);
  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    replyTo: REPLY_TO,
    subject: `Changement de formule — ${qui}`,
    html,
  });
}

// [P3] Mail APRÈS SIGNATURE de la fiche actualisée (changement de formule). UN SEUL
// mail : confirme la signature + la nouvelle formule active, et indique le reste
// EXACT à régler (recalculé serveur) + comment payer. Remplace le mail générique de
// re-signature quand il reste quelque chose à payer (pas de doublon).
export async function sendChangementSigne(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  nouvelleFormuleLabel: string;
  phrases: string[];
  resteEuros: number;
  cas: "a" | "b";
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const base = siteUrl() ?? SITE_URL;
  const salutation = d.mineur ? "Bonjour," : `Bonjour ${d.prenom},`;
  const titre = "Votre fiche est signée";
  const corps: string[] = [
    `Votre fiche est signée et votre nouvelle formule (<strong>${escapeHtml(d.nouvelleFormuleLabel)}</strong>) est active.`,
  ];
  for (const p of d.phrases) corps.push(escapeHtml(p));
  if (d.resteEuros > 0) {
    const quoi = d.cas === "b" ? "pour ce supplément" : "pour votre nouvelle formule";
    corps.push(`Il vous reste <strong>${euro(d.resteEuros)}</strong> à régler ${quoi}.`);
    corps.push("Vous pouvez payer par carte ou en espèces depuis votre espace. En espèces, vous réglerez auprès de votre professeur lors de votre prochain cours.");
  } else {
    corps.push("Il n'y a rien de plus à régler. Merci !");
  }
  const paras = corps.map((p) => `<p style="line-height:1.6;color:#444">${p}</p>`).join("");
  const boutons = d.resteEuros > 0 ? `<p style="margin:10px 0 18px">${button(`${base}/mon-espace`, "Voir ce qu'il reste à régler")}</p>` : "";
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${titre} 🥊</h1>
    <p style="line-height:1.6;color:#444">${salutation}</p>
    ${paras}
    ${boutons}
    <p style="line-height:1.6;color:#444;margin-top:12px">À très bientôt au club,<br/>L'équipe ${CLUB.nomCourt}</p>
    <p style="font-size:12px;color:#999;margin-top:22px"><a href="${unsubscribeUrl(d.email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a></p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: titre, html });
}

// [021] Décalage d'échéances — UN SEUL mail à l'adhérent (parent si mineur),
// vouvoyé, ton chaleureux, avec le NOUVEL échéancier (date + montant de chaque
// échéance restante). Aucune mention du motif interne.
export async function sendDecalageEcheances(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  echeances: { numero: number; montant: number; date: string }[];
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const salutation = d.mineur ? "Bonjour," : `Bonjour ${d.prenom},`;
  const titre = "Votre nouvel échéancier";
  const dateFr = (iso: string) => {
    const [y, m, j] = iso.split("-");
    return `${j}/${m}/${y}`;
  };
  const lignes = d.echeances
    .map((e) => `<li style="margin:4px 0;color:#444">Prélèvement ${e.numero} : <strong>${euro(e.montant)}</strong> le <strong>${dateFr(e.date)}</strong></li>`)
    .join("");
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${titre} 🗓️</h1>
    <p style="line-height:1.6;color:#444">${salutation}</p>
    <p style="line-height:1.6;color:#444">À la suite de votre demande, nous avons décalé vos prochaines échéances. Voici votre nouvel échéancier :</p>
    <ul style="margin:12px 0 16px;padding-left:20px">${lignes}</ul>
    <p style="line-height:1.6;color:#444">Rien d'autre à faire de votre côté : les prélèvements se feront automatiquement aux nouvelles dates, sur la carte déjà enregistrée.</p>
    <p style="line-height:1.6;color:#444;margin-top:12px">À très bientôt au club,<br/>L'équipe ${CLUB.nomCourt}</p>
    <p style="font-size:12px;color:#999;margin-top:22px"><a href="${unsubscribeUrl(d.email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a></p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: titre, html });
}

// [025] Encaissement espèces sur un dossier carte + nouvel échéancier. UN SEUL mail,
// vouvoyé, sans accord de genre, sans tiret long, sans la note interne. Deux variantes :
// soldé (plus aucun prélèvement) ou nouvel échéancier restant.
export async function sendEncaissementEcheancier(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  especesEuros: number; // 0 = simple modification (sans encaissement)
  dateFr: string; // "JJ/MM/AAAA"
  echeances: { numero: number; montant: number; date: string }[];
  resteEuros: number;
  solde: boolean;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const salutation = d.mineur ? "Bonjour," : `Bonjour ${d.prenom},`;
  const titre = d.solde ? "Votre inscription est réglée" : "Votre nouvel échéancier";
  const dateIsoFr = (iso: string) => { const [y, m, j] = iso.split("-"); return `${j}/${m}/${y}`; };
  const recu = d.especesEuros > 0
    ? `<p style="line-height:1.6;color:#444">Nous avons bien reçu votre règlement de <strong>${euro(d.especesEuros)}</strong> en espèces le <strong>${d.dateFr}</strong>.</p>`
    : "";

  let corps: string;
  if (d.solde) {
    corps = `${recu}<p style="line-height:1.6;color:#444">Votre inscription est entièrement réglée. Aucun autre prélèvement ne sera effectué.</p>`;
  } else {
    const lignes = d.echeances
      .map((e) => `<li style="margin:4px 0;color:#444"><strong>${euro(e.montant)}</strong> le <strong>${dateIsoFr(e.date)}</strong></li>`)
      .join("");
    corps = `${recu}
      <p style="line-height:1.6;color:#444">Voici votre nouvel échéancier :</p>
      <ul style="margin:12px 0 16px;padding-left:20px">${lignes}</ul>
      <p style="line-height:1.6;color:#444">Il vous reste <strong>${euro(d.resteEuros)}</strong> à régler. Ces montants seront prélevés automatiquement sur votre carte.</p>`;
  }

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${titre}</h1>
    <p style="line-height:1.6;color:#444">${salutation}</p>
    ${corps}
    <p style="line-height:1.6;color:#444;margin-top:12px">À très bientôt au club,<br/>L'équipe ${CLUB.nomCourt}</p>
    <p style="font-size:12px;color:#999;margin-top:22px"><a href="${unsubscribeUrl(d.email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a></p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: titre, html });
}

// [026] Encaissement espèces sur un dossier « paiement à finaliser ». UN SEUL mail,
// vouvoyé, sans accord de genre, sans tiret long, sans note interne. Trois variantes :
// soldé / reste à régler en espèces au club / reste à régler par carte (bouton espace).
export async function sendEncaissementAFinaliser(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  especesEuros: number;
  dateFr: string; // "JJ/MM/AAAA"
  solde: boolean;
  resteEuros: number;
  resteMode: "especes" | "carte";
  lienEspace?: string | null;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const salutation = d.mineur ? "Bonjour," : `Bonjour ${d.prenom},`;
  const titre = d.solde ? "Votre inscription est réglée" : "Nous avons bien reçu votre règlement";
  const recu = `<p style="line-height:1.6;color:#444">Nous avons bien reçu votre règlement de <strong>${euro(d.especesEuros)}</strong> en espèces le <strong>${d.dateFr}</strong>.</p>`;
  let corps: string;
  if (d.solde) {
    corps = `${recu}<p style="line-height:1.6;color:#444">Votre inscription est entièrement réglée. Merci !</p>`;
  } else if (d.resteMode === "especes") {
    corps = `${recu}<p style="line-height:1.6;color:#444">Il vous reste <strong>${euro(d.resteEuros)}</strong> à régler en espèces auprès du club.</p>`;
  } else {
    const lien = d.lienEspace || `${siteUrl() ?? SITE_URL}/mon-espace`;
    corps = `${recu}
      <p style="line-height:1.6;color:#444">Il vous reste <strong>${euro(d.resteEuros)}</strong> à régler par carte depuis votre espace :</p>
      ${button(lien, "Régler le reste par carte")}`;
  }
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${titre}</h1>
    <p style="line-height:1.6;color:#444">${salutation}</p>
    ${corps}
    <p style="line-height:1.6;color:#444;margin-top:12px">À très bientôt au club,<br/>L'équipe ${CLUB.nomCourt}</p>
    <p style="font-size:12px;color:#999;margin-top:22px"><a href="${unsubscribeUrl(d.email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a></p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: titre, html });
}

// [023] Affectation sur une période — UN SEUL mail récapitulatif par prof (jamais un
// mail par séance ; jamais pour une séance passée : l'appelant ne transmet que les
// séances d'aujourd'hui et futures). Liste des cours + période + nombre de séances.
export async function sendAffectationPeriode(d: {
  email: string;
  prenom: string;
  cours: { libelle: string; jour: string; horaire: string }[];
  premiereSeance: string; // "samedi 6 septembre"
  derniereSeance: string;
  nbSeances: number;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const titre = "Vos cours à venir";
  // Sans accord de genre, sans tiret long. « Libellé, le mardi de 19h30 à 21h ».
  const lignes = d.cours
    .map((c) => `<li style="margin:4px 0;color:#444">${escapeHtml(c.libelle)}, le ${escapeHtml(c.jour.toLowerCase())} ${escapeHtml(c.horaire)}</li>`)
    .join("");
  const periode = d.premiereSeance === d.derniereSeance ? `le ${d.premiereSeance}` : `du ${d.premiereSeance} au ${d.derniereSeance}`;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${titre}</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${escapeHtml(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">Voici les cours qui vous sont confiés ${periode} :</p>
    <ul style="margin:12px 0 16px;padding-left:20px">${lignes}</ul>
    <p style="line-height:1.6;color:#444">Soit <strong>${d.nbSeances}</strong> séance${d.nbSeances > 1 ? "s" : ""} à venir. Merci pour votre engagement !</p>
    <p style="line-height:1.6;color:#444;margin-top:12px">L'équipe ${CLUB.nomCourt}</p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: titre, html });
}

// [018] Relance d'un changement de formule (section 5). Contenu adaptatif fourni
// par mailRelanceChangement (lib/changement-formule). Boutons payer/signer.
export async function sendRelanceChangement(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  numero: 1 | 2;
  restant: { paiementCarte: boolean; signature: boolean };
  montantEuros: number;
  lienPayer?: string | null;
  lienSigner?: string | null;
}) {
  const client = getResend();
  if (!client) return { skipped: true as const };
  const base = siteUrl() ?? SITE_URL;
  const m = mailRelanceChangement({
    prenom: d.prenom, mineur: d.mineur, numero: d.numero, restant: d.restant,
    montantEuros: d.montantEuros, clubNom: CLUB.nomCourt,
  });
  const paras = m.corps.map((p) => `<p style="line-height:1.6;color:#444">${escapeHtml(p)}</p>`).join("");
  const actions: string[] = [];
  if (m.boutons.includes("payer")) actions.push(button(d.lienPayer ?? `${base}/mon-espace`, "Régler le supplément"));
  if (m.boutons.includes("signer")) actions.push(button(d.lienSigner ?? `${base}/mon-espace`, "Signer ma fiche"));
  const boutons = actions.length ? `<p style="margin:10px 0 18px">${actions.join("&nbsp;&nbsp;")}</p>` : "";
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(m.objet)} 🥊</h1>
    <p style="line-height:1.6;color:#444">${escapeHtml(m.salutation)}</p>
    ${paras}
    ${boutons}
    <p style="line-height:1.6;color:#444;margin-top:8px">${escapeHtml(m.signature).replace(/\n/g, "<br>")}</p>
    <p style="font-size:12px;color:#999;margin-top:22px"><a href="${unsubscribeUrl(d.email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a></p>
  `);
  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject: m.objet, html });
}

export type RemboursementContexte = {
  montant: number;
  canal: "stripe" | "especes" | "virement";
  total: boolean; // true = tout le remboursable a été remboursé
  ferme: boolean; // true = fin d'inscription
  echeancesFutures: number; // nb d'échéances futures qui existaient (0 si 1 fois)
};

/** Matrice ADAPTATIVE du mail de remboursement : ne mentionne QUE ce qui
 *  s'applique réellement (canal réel, total/partiel, fermeture ou non,
 *  prélèvements à venir uniquement s'il existait des échéances futures).
 *  Fonction PURE (testable) → renvoie sujet + lignes du corps. */
export function messageRemboursement(d: RemboursementContexte): {
  subject: string;
  ligneMontant: string;
  ligneSituation: string;
} {
  const moyen =
    d.canal === "especes"
      ? "en espèces"
      : d.canal === "virement"
        ? "par virement"
        : "sur votre carte bancaire";

  // Ligne montant : total vs partiel.
  const ligneMontant = d.total
    ? `Vous avez été remboursé de l'intégralité de votre paiement, soit <strong>${euro(d.montant)}</strong>, ${moyen}.`
    : `Vous avez été remboursé de <strong>${euro(d.montant)}</strong> ${moyen}.`;

  // Ligne situation : combine fermeture × prélèvements futurs RÉELS.
  const aDesEcheances = d.echeancesFutures > 0;
  let ligneSituation = "";
  if (d.ferme) {
    ligneSituation = aDesEcheances
      ? "Vos prélèvements à venir sont arrêtés et votre inscription prend fin."
      : "Votre inscription prend fin.";
  } else if (aDesEcheances) {
    // Cas qui marche déjà : fractionné partiel sans fermeture.
    ligneSituation =
      "Vos prélèvements se poursuivent normalement aux dates prévues.";
  }
  // (!ferme && pas d'échéances → aucune ligne situation : rien à dire.)

  return {
    subject: d.ferme
      ? "Remboursement et fin de votre inscription"
      : "Confirmation de votre remboursement",
    ligneMontant,
    ligneSituation,
  };
}

/** 6 — Email à l'adhérent : remboursement effectué. Le montant est le montant
 *  RÉELLEMENT remboursé. Wording via la matrice pure messageRemboursement. */
export async function sendRemboursement(
  d: RemboursementContexte & { prenom: string; email: string },
) {
  const client = getResend();
  if (!client) return { skipped: true };

  const { subject, ligneMontant, ligneSituation } = messageRemboursement(d);

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Confirmation de remboursement</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">${ligneMontant}</p>
    ${ligneSituation ? `<p style="line-height:1.6;color:#444">${ligneSituation}</p>` : ""}
    <p style="margin:6px 0">${button(`${SITE_URL}/mon-espace`, "Voir mon dossier")}</p>
    <p style="line-height:1.6;color:#666;font-size:13px">Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({ from: FROM, to: d.email, replyTo: REPLY_TO, subject, html });
}

/** 6 bis — Email à l'adhérent : dossier ENTIÈREMENT validé (paiement engagé +
 *  4 documents validés). Envoyé UNE SEULE FOIS (flag mail_dossier_complet_envoye
 *  géré par l'appelant). Ton positif. */
export async function sendDossierComplet(d: { prenom: string; email: string }) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Votre dossier est complet ✅</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">Votre dossier d'inscription est complet et validé. Tout est en ordre, vous êtes prêt(e) pour la saison. À bientôt à la salle !</p>
    <p style="margin:6px 0">${button(`${SITE_URL}/mon-espace`, "Voir mon dossier")}</p>
    <p style="line-height:1.6;color:#666;font-size:13px">Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Votre dossier d'inscription est validé",
    html,
  });
}

/** 7 — Email à l'adhérent : fin d'inscription SANS remboursement (clôture). */
export async function sendFinInscription(d: {
  prenom: string;
  email: string;
  date?: string | null;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const quand = d.date
    ? ` à la date du <strong>${formatDateFr(d.date.slice(0, 10))}</strong>`
    : "";
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Votre inscription a pris fin</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${formaterPrenom(d.prenom)},</p>
    <p style="line-height:1.6;color:#444">Votre adhésion au <strong>${CLUB.nom}</strong> a été clôturée${quand}. Vos éventuels prélèvements à venir sont arrêtés.</p>
    <p style="line-height:1.6;color:#444">Vous restez le bienvenu si vous souhaitez revenir : il suffira de vous réinscrire en ligne.</p>
    <p style="margin:6px 0">${button(`${SITE_URL}/inscription`, "Me réinscrire")}</p>
    <p style="line-height:1.6;color:#666;font-size:13px">Une question ? Écrivez-nous à ${CLUB.email}.</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Clôture de votre inscription",
    html,
  });
}

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

// ---- Helpers exposés pour le module Campagnes ----
export const MAIL_FROM = FROM;
export function getResendClient(): Resend | null {
  return getResend();
}
/**
 * Rend le contenu texte d'une CAMPAGNE (marketing) dans le gabarit du club.
 * Si `email` est fourni, ajoute un pied de page avec le lien de désinscription
 * (RGPD). Les mails TRANSACTIONNELS utilisent `wrap()` directement → pas de lien.
 */
export function renderCampagne(contenu: string, email?: string, blocHtml?: string): string {
  // Le contenu est échappé (sécurité), puis les jetons de bouton sont remplacés
  // par de vrais CTA orange cliquables (style identique aux transactionnels).
  const corpsTexte = escapeHtml(contenu)
    .replace(
      /\{\{bouton_inscription\}\}/g,
      button(`${SITE_URL}/inscription`, "S'inscrire maintenant"),
    )
    .replace(
      /\{\{bouton_espace\}\}/g,
      button(`${SITE_URL}/mon-espace`, "Accéder à mon espace"),
    )
    .replace(
      /\{\{bouton_finaliser\}\}/g,
      button(`${SITE_URL}/mon-espace`, "Finaliser mon inscription"),
    );
  const corps = `<div style="line-height:1.6;color:#222;white-space:pre-wrap">${corpsTexte}</div>`;
  const pied = email
    ? `<div style="margin-top:22px;padding-top:14px;border-top:1px solid #eee;font-size:12px;color:#999;line-height:1.5">
        Vous recevez cet email en tant que membre du Punching Boxe.<br/>
        <a href="${unsubscribeUrl(email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a>
       </div>`
    : "";
  // blocHtml : HTML de confiance construit côté serveur (ex. encadré « Avant /
  // Désormais » du planning), inséré entre le corps et le pied de désinscription.
  return wrap(corps + (blocHtml || "") + pied);
}

/** Formulaire de contact → email à Pascal (avec reply-to vers l'expéditeur). */
export async function sendContactMessage(d: {
  nom: string;
  email: string;
  telephone?: string;
  message: string;
}) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Nouveau message de contact</h1>
    <div style="border:1px solid #eee;border-radius:12px;padding:16px;margin:14px 0">
      <p style="margin:4px 0"><strong>Nom :</strong> ${escapeHtml(d.nom)}</p>
      <p style="margin:4px 0"><strong>Email :</strong> ${escapeHtml(d.email)}</p>
      <p style="margin:4px 0"><strong>Téléphone :</strong> ${escapeHtml(d.telephone || "—")}</p>
      <p style="margin:10px 0 4px"><strong>Message :</strong></p>
      <p style="margin:4px 0;line-height:1.6;color:#444">${escapeHtml(d.message).replace(/\n/g, "<br>")}</p>
    </div>
  `);

  return client.emails.send({
    from: FROM,
    to: ADMIN_TO,
    replyTo: d.email,
    subject: `Nouveau message de contact — ${d.nom}`,
    html,
  });
}

/** Accusé de réception au visiteur ayant rempli le formulaire de contact. */
export async function sendContactConfirmation(d: { nom: string; email: string }) {
  const client = getResend();
  if (!client) return { skipped: true };

  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 8px">Message bien reçu</h1>
    <p style="line-height:1.6;color:#444">Bonjour ${escapeHtml(d.nom)},</p>
    <p style="line-height:1.6;color:#444">Nous avons bien reçu votre message et vous répondrons dans les plus brefs délais.</p>
    <p style="line-height:1.6;color:#666;font-size:13px;margin-top:16px">L'équipe du ${CLUB.nom}</p>
  `);

  return client.emails.send({
    from: FROM,
    to: d.email,
    replyTo: REPLY_TO,
    subject: "Nous avons bien reçu votre message",
    html,
  });
}

/**
 * Relance de séance d'essai (1 = J+1, 2 = J+7). Ton chaleureux, adapté au parent
 * pour un mineur (via mailRelanceEssai). Bouton vers la création d'espace/inscription.
 * Inclut le lien de désinscription.
 */
export async function sendRelanceEssai(d: {
  email: string;
  // Une ou plusieurs personnes (famille : même email + même séance) → un seul mail.
  personnes: { prenom: string; mineur: boolean }[];
  coursLabel?: string | null;
  numero: 1 | 2;
}) {
  const email = (d.email || "").trim();
  if (!email) return { skipped: true as const };
  const client = getResend();
  if (!client) return { skipped: true as const };

  const m = mailRelanceEssai({ personnes: d.personnes, coursLabel: d.coursLabel, numero: d.numero, clubNom: CLUB.nomCourt });
  const paras = m.corps.map((p) => `<p style="line-height:1.6;color:#444">${escapeHtml(p)}</p>`).join("");
  const apres = m.apresBouton ? `<p style="line-height:1.6;color:#666;font-size:13px">${escapeHtml(m.apresBouton)}</p>` : "";
  const signature = `<p style="line-height:1.6;color:#444;margin-top:16px">${escapeHtml(m.signature).replace(/\n/g, "<br>")}</p>`;
  // Lien d'inscription depuis l'URL canonique (NEXT_PUBLIC_SITE_URL), jamais une
  // URL de déploiement ; repli sur SITE_URL (déjà canonique) si non définie.
  const base = siteUrl() ?? SITE_URL;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(m.objet)} 🥊</h1>
    <p style="line-height:1.6;color:#444">${escapeHtml(m.salutation)}</p>
    ${paras}
    <p style="margin:16px 0 4px">${button(`${base}/inscription`, m.boutonLabel)}</p>
    ${apres}
    ${signature}
    <p style="font-size:12px;color:#999;margin-top:22px">
      <a href="${unsubscribeUrl(email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a>
    </p>
  `);
  return client.emails.send({ from: FROM, to: email, replyTo: REPLY_TO, subject: m.objet, html });
}

/**
 * Relance d'un DOSSIER sans mode de paiement (statut « à finaliser », mode null).
 * Contenu adaptatif (documents manquants / paiement), vouvoiement, parent si
 * mineur. Bouton vers l'espace adhérent (compléter + payer). Lien de désinscription.
 */
export async function sendRelanceDossier(d: {
  email: string;
  prenom: string;
  mineur: boolean;
  numero: 1 | 2;
  etat: EtatRelance;
  manques: string[];
}) {
  const email = (d.email || "").trim();
  if (!email) return { skipped: true as const };
  const client = getResend();
  if (!client) return { skipped: true as const };

  const m = mailRelanceDossier({ prenom: d.prenom, mineur: d.mineur, numero: d.numero, etat: d.etat, manques: d.manques, clubNom: CLUB.nomCourt });
  const paras = m.corps.map((p) => `<p style="line-height:1.6;color:#444">${escapeHtml(p)}</p>`).join("");
  const signature = `<p style="line-height:1.6;color:#444;margin-top:16px">${escapeHtml(m.signature).replace(/\n/g, "<br>")}</p>`;
  const base = siteUrl() ?? SITE_URL;
  const html = wrap(`
    <h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(m.objet)} 🥊</h1>
    <p style="line-height:1.6;color:#444">${escapeHtml(m.salutation)}</p>
    ${paras}
    <p style="margin:16px 0 4px">${button(`${base}/mon-espace`, m.boutonLabel)}</p>
    ${signature}
    <p style="font-size:12px;color:#999;margin-top:22px">
      <a href="${unsubscribeUrl(email)}" style="color:#999;text-decoration:underline">Se désinscrire des communications</a>
    </p>
  `);
  return client.emails.send({ from: FROM, to: email, replyTo: REPLY_TO, subject: m.objet, html });
}
