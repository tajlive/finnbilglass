/**
 * E-postutsending — én vei.
 *
 * Brevo-kontoen er slettet (2026-11-04). All utgående post går via Resend, som
 * også er det som leverer kvitteringene uten `List-Unsubscribe`. Funksjonen er
 * bevisst tynn: kallstedene eier innholdet, denne eier transporten og feilene.
 */
import type { Env } from './types';

export interface Mail {
  to: string;
  /** Frozen sender address for a durable outbox message. */
  from?: string;
  subject: string;
  html: string;
  text: string;
  /** Kunden skal kunne svare til denne adressen. Utelates for interne varsler. */
  replyTo?: string;
  idempotencyKey?: string;
}

/** Avsenderadressen. Domenet er verifisert hos Resend. */
export function avsenderEpost(env: Env): string {
  return env.SUPPORT_FROM_EMAIL || 'support@finnbilglass.no';
}

/** Sender én e-post via Resend. Returnerer aldri «ok» uten at API-et svarte 2xx. */
export async function sendMail(env: Env, mail: Mail): Promise<{ ok: boolean; error?: string; id?: string }> {
  if (!env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY mangler' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        ...(mail.idempotencyKey ? { 'Idempotency-Key': mail.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: `Finnbilglass <${mail.from ?? avsenderEpost(env)}>`,
        to: [mail.to],
        ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      }),
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      return { ok: false, error: `Resend ${r.status}${txt ? ': ' + txt.slice(0, 160) : ''}` };
    }
    // Resend returns an ID for delivery reconciliation. 2xx is authoritative even if JSON is absent.
    const response: unknown = await r.json().catch(() => null);
    const id = response && typeof response === 'object' && 'id' in response && typeof response.id === 'string' ? response.id : undefined;
    return { ok: true, ...(id ? { id } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Ukjent feil ved e-postutsending.' };
  }
}


/** Format a staff-approved case reply. Never makes an automatic glass/price decision. */
export function buildCaseReplyPayload(
  env: Env, to: string, navn: string | null, regnr: string | null, message: string
): Mail {
  const from = avsenderEpost(env);
  const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c] as string));
  const subject = `Svar fra Finnbilglass — din forespørsel${regnr ? ' (' + regnr + ')' : ''}`;
  const html = '<p>Hei' + (navn ? ' ' + esc(navn) : '') + ',</p>'
    + '<p>' + esc(message).replace(/\n/g, '<br>') + '</p>'
    + '<p>— Finnbilglass</p>'
    + '<p style="color:#637286;font-size:12px">Svar på e-post til ' + esc(from)
    + '. Vi svarer gjerne på spørsmål om glasset eller leveransen.</p>';
  return {
    to, from, subject, html,
    text: `Hei${navn ? ' ' + navn : ''}.
${message}
— Finnbilglass`,
    replyTo: from,
  };
}

/** Legacy callers keep the same rendering but durable replies persist the
 * entire returned message before the provider is ever contacted.
 */
export async function sendCaseReply(
  env: Env, to: string, navn: string | null, regnr: string | null, message: string, idempotencyKey?: string,
): Promise<{ ok: boolean; error?: string; id?: string }> {
  return sendMail(env, {...buildCaseReplyPayload(env,to,navn,regnr,message),idempotencyKey});
}

/** Mottaker for interne driftsvarsler (bl.a. ny kundehenvendelse). */
export const ADMIN_VARSEL_EPOST = 'support@finnbilglass.no';

export interface NyHenvendelseVarsel {
  id: number;
  regnr: string | null;
  navn: string;
  kontakt: string;
  melding: string | null;
  /** Tidspunkt for innsending, epoch ms. */
  opprettet: number;
  bil?: { merke?: string | null; modell?: string | null; aar?: number | null } | null;
}

/**
 * Internt varsel om en ny kundehenvendelse. Inneholder kun det kunden selv
 * sendte inn — aldri pris, rabatt eller Eurokode. Formålet er at en ny sak
 * aldri skal bli liggende usett i /ops.
 */
export function buildInquiryAdminNotification(env: Env, v: NyHenvendelseVarsel): Mail {
  const from = avsenderEpost(env);
  const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c] as string));
  const bilTekst = [v.bil?.merke, v.bil?.modell]
    .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    .join(' ');
  const emneDeler = [`Ny henvendelse #${v.id}`];
  if (v.regnr) emneDeler.push(v.regnr);
  if (bilTekst) emneDeler.push(bilTekst);
  const subject = emneDeler.join(' – ');
  const tid = new Intl.DateTimeFormat('nb-NO', {
    timeZone: 'Europe/Oslo', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  }).format(new Date(v.opprettet));
  const bilLinje = bilTekst ? `${bilTekst}${v.bil?.aar ? ` (${v.bil.aar})` : ''}` : 'Ikke kjent';
  const text = [
    'Ny henvendelse mottatt via finnbilglass.no.',
    '',
    `Saksnummer: #${v.id}`,
    `Tidspunkt: ${tid}`,
    `Navn: ${v.navn}`,
    `Kontakt: ${v.kontakt}`,
    `Registreringsnummer: ${v.regnr || 'Ikke oppgitt'}`,
    `Bil: ${bilLinje}`,
    '',
    'Kundens melding:',
    v.melding || 'Ingen melding',
    '',
    'Se saken: https://finnbilglass.no/ops',
  ].join('\n');
  const html = '<p>Ny henvendelse mottatt via finnbilglass.no.</p>'
    + '<p>Saksnummer: #' + v.id + '<br>'
    + 'Tidspunkt: ' + esc(tid) + '<br>'
    + 'Navn: ' + esc(v.navn) + '<br>'
    + 'Kontakt: ' + esc(v.kontakt) + '<br>'
    + 'Registreringsnummer: ' + esc(v.regnr || 'Ikke oppgitt') + '<br>'
    + 'Bil: ' + esc(bilLinje) + '</p>'
    + '<p>Kundens melding:<br>' + esc(v.melding || 'Ingen melding').replace(/\n/g, '<br>') + '</p>'
    + '<p><a href="https://finnbilglass.no/ops">Se saken i /ops</a></p>';
  return {
    to: ADMIN_VARSEL_EPOST, from, subject, html, text,
    idempotencyKey: `inquiry-notify-${v.id}`,
  };
}

/**
 * Sender varselet om ny henvendelse til support. Strengt best-effort:
 * returnerer feil i stedet for å kaste, og uten RESEND_API_KEY hoppes
 * sendingen stille over (kun logg på kallstedet via returverdien).
 */
export async function notifyAdminNewInquiry(
  env: Env, v: NyHenvendelseVarsel,
): Promise<{ ok: boolean; error?: string; id?: string }> {
  if (!env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY mangler' };
  try {
    const r = await sendMail(env, buildInquiryAdminNotification(env, v));
    if (!r.ok) console.error(`admin-varsel henvendelse #${v.id} feilet:`, r.error);
    return r;
  } catch (e) {
    console.error(`admin-varsel henvendelse #${v.id} feilet:`, e);
    return { ok: false, error: e instanceof Error ? e.message : 'Ukjent feil ved admin-varsel.' };
  }
}
