/**
 * Citation-request email: one per user, a few days after they first use their key.
 *
 * A daily cron (wrangler.toml [triggers]) picks users who
 *   - have used a key (a usage_daily row) at least CITATION_DELAY_DAYS ago,
 *   - have not had the email and have not unsubscribed,
 *   - do not own an admin key (the operator),
 * and sends at most CITATION_DAILY_LIMIT of them through Resend, one at a time. The backlog of existing users drains at that rate,
 * then the same job keeps up with new ones. Nothing is sent unless CITATION_EMAILS = "on" and Resend is configured.
 */
import type { Env } from "./env";
import { isoNow, randomToken, sha256hex } from "./crypto";
import { canSendEmail, EmailError, sendEmails, type OutgoingEmail } from "./email";
import { escapeHtml, html, json, readBody } from "./http";
import { CITATION_TEXT, DOI_URL, messagePage } from "./pages";

// Start low: a new sending domain earns its reputation slowly, and signup addresses are unverified.
const DEFAULT_DAILY_LIMIT = 25;
const MAX_DAILY_LIMIT = 45; // one Resend call per email; stays well inside Workers' per-invocation subrequest limit
const SEND_GAP_MS = 600; // Resend's default rate limit is a few requests per second
const DEFAULT_DELAY_DAYS = 3;

interface Recipient {
  email: string;
  name: string | null;
  unsub_token: string | null;
}

const dailyLimit = (env: Env) => Math.min(MAX_DAILY_LIMIT, Math.max(1, parseInt(env.CITATION_DAILY_LIMIT ?? "", 10) || DEFAULT_DAILY_LIMIT));
const delayDays = (env: Env) => Math.max(0, parseInt(env.CITATION_DELAY_DAYS ?? "", 10) || DEFAULT_DELAY_DAYS);
const enabled = (env: Env) => env.CITATION_EMAILS === "on";
const dayIso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);

const ELIGIBLE_WHERE = `
  u.citation_email_at IS NULL AND u.unsubscribed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM api_keys a WHERE a.owner_email = u.email AND a.tier = 'admin')
  AND (SELECT min(d.day) FROM usage_daily d JOIN api_keys k ON k.id = d.key_id WHERE k.owner_email = u.email) <= ?`;

export function unsubscribeUrl(env: Env, token: string): string {
  return `${env.PUBLIC_URL}/unsubscribe?t=${encodeURIComponent(token)}`;
}

export function citationEmail(env: Env, to: string, name: string | null, token: string): OutgoingEmail {
  const unsub = unsubscribeUrl(env, token);
  const citeUrl = `${env.PUBLIC_URL}/#cite`;
  const hello = name?.trim() ? `Hello ${name.trim()},` : "Hello,";
  const subject = "A small favour: citing the India Air Quality Database";
  const text = [
    hello,
    "",
    "Thank you for using the India Air Quality Database. If it has been useful in a paper, report, story or product, a citation would help us a great deal:",
    "",
    CITATION_TEXT,
    "",
    `(BibTeX and other formats: ${citeUrl})`,
    "",
    "Citations are how we show that the database is used, and that is what lets us keep providing it as high-quality, open data, free of charge. If you have published something with it, we would love to hear about it: just reply to this email.",
    "",
    "Ayush Patnaik, XKDR Forum",
    "",
    "--",
    `You are receiving this once because you signed up for an API key. Unsubscribe: ${unsub}`,
  ].join("\n");
  const p = 'style="font-size:15px;line-height:1.7;margin:0 0 18px"';
  const htmlBody = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"><title>${escapeHtml(subject)}</title></head><body style="margin:0;padding:0;background:#f2f1f0">
<div style="background:#f2f1f0;padding:32px 16px;font-family:Georgia,'Times New Roman',serif;color:#000">
  <div style="max-width:560px;margin:0 auto;background:#f2f1f0">
    <div style="height:6px;background:#f57d6a;width:64px;margin-bottom:22px"></div>
    <p style="font-family:Helvetica,Arial,sans-serif;font-weight:800;font-size:11px;letter-spacing:.2em;text-transform:uppercase;margin:0 0 18px">India Air Quality Database · XKDR Forum</p>
    <p ${p}>${escapeHtml(hello)}</p>
    <p ${p}>Thank you for using the India Air Quality Database. If it has been useful in a paper, report, story or product, a citation would help us a great deal:</p>
    <div style="background:#000;color:#f2f1f0;font-family:Menlo,Consolas,monospace;font-size:13px;line-height:1.6;padding:16px 18px;margin:0 0 10px">Patnaik, A. (2026). <i>India Air Quality Database</i>. XKDR Forum. <a href="${escapeHtml(DOI_URL)}" style="color:#f57d6a">${escapeHtml(DOI_URL)}</a></div>
    <p style="font-size:13px;line-height:1.6;color:#4b4b4b;margin:0 0 22px">BibTeX and other formats: <a href="${escapeHtml(citeUrl)}" style="color:#000">${escapeHtml(citeUrl.replace(/^https?:\/\//, ""))}</a></p>
    <p ${p}>Citations are how we show that the database is used, and that is what lets us keep providing it as high-quality, open data, free of charge. If you have published something with it, we would love to hear about it: just reply to this email.</p>
    <p style="font-size:15px;line-height:1.7;margin:0 0 30px">Ayush Patnaik, XKDR Forum</p>
    <p style="font-size:12px;line-height:1.6;color:#4b4b4b;margin:0;border-top:1px solid #000;padding-top:12px">You are receiving this once because you signed up for an API key. <a href="${escapeHtml(unsub)}" style="color:#4b4b4b">Unsubscribe</a></p>
  </div>
</div>
</body></html>`;
  return {
    from: env.CITATION_FROM || env.EMAIL_FROM,
    to: [to],
    reply_to: env.CONTACT_EMAIL,
    subject,
    text,
    html: htmlBody,
    headers: {
      "List-Unsubscribe": `<${unsub}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

/**
 * The daily job. Returns what it did, for logs and the admin route.
 *
 * At most one run a day: users are claimed (citation_email_at = now) before anything is sent, and a run that finds a claim
 * dated today does nothing, so the cron and a manual run cannot both send. Each email is sent and recorded on its own,
 * so one rejected address cannot hold up the rest: a permanent rejection is stored in citation_email_error and the user
 * leaves the queue; a transient one (429, 5xx, network) releases the claims not yet sent and stops until tomorrow.
 * A crash mid-run leaves claims in place: someone may miss the email, nobody gets it twice.
 */
export async function runCitationEmails(env: Env): Promise<{ status: string; sent: number; failed?: number; released?: number }> {
  if (!enabled(env)) return { status: "disabled (CITATION_EMAILS is not \"on\")", sent: 0 };
  if (!canSendEmail(env)) return { status: "email provider not configured", sent: 0 };

  const today = dayIso(0);
  const ranToday = await env.KEYS.prepare("SELECT 1 FROM users WHERE citation_email_at >= ? LIMIT 1").bind(today).first();
  if (ranToday) return { status: `already ran today (${today})`, sent: 0 };

  const cutoff = dayIso(delayDays(env) * 86_400_000);
  const { results } = await env.KEYS.prepare(
    `SELECT u.email, u.name, u.unsub_token FROM users u WHERE ${ELIGIBLE_WHERE} ORDER BY u.created_at LIMIT ?`,
  ).bind(cutoff, dailyLimit(env)).all<Recipient>();
  let batch = results ?? [];
  if (batch.length === 0) return { status: "nothing to send", sent: 0 };

  // Claim everyone and give them an unsubscribe token before the email that carries it goes out.
  const claimedAt = isoNow();
  for (const r of batch) if (!r.unsub_token) r.unsub_token = randomToken(24);
  await env.KEYS.batch(batch.map((r) => env.KEYS.prepare(
    "UPDATE users SET citation_email_at = ?, unsub_token = coalesce(unsub_token, ?) WHERE email = ? AND citation_email_at IS NULL",
  ).bind(claimedAt, r.unsub_token, r.email)));
  // Send only to the users this run actually claimed (an overlapping run may have taken some), with their stored token.
  const mine = await env.KEYS.prepare("SELECT email, name, unsub_token FROM users WHERE citation_email_at = ?").bind(claimedAt).all<Recipient>();
  batch = mine.results ?? [];

  let sent = 0;
  const failed: { email: string; error: string }[] = [];
  let released: string[] = [];
  for (let i = 0; i < batch.length; i++) {
    const r = batch[i];
    try {
      // Per-recipient idempotency key: a repeat within 24 h is a no-op at Resend.
      await sendEmails(env, [citationEmail(env, r.email, r.name, r.unsub_token!)], `citation/${(await sha256hex(r.email)).slice(0, 40)}`);
      sent++;
    } catch (e) {
      if (e instanceof EmailError && e.permanent) {
        failed.push({ email: r.email, error: e.message.slice(0, 500) });
      } else {
        // Transient: put this one and everyone after it back in the queue, try again tomorrow.
        console.error("[citation] stopping on transient error:", e instanceof Error ? e.message : String(e));
        released = batch.slice(i).map((x) => x.email);
        break;
      }
    }
    if (i < batch.length - 1) await new Promise((res) => setTimeout(res, SEND_GAP_MS));
  }

  const updates = [
    ...failed.map((f) => env.KEYS.prepare("UPDATE users SET citation_email_error = ? WHERE email = ?").bind(f.error, f.email)),
    ...released.map((e) => env.KEYS.prepare("UPDATE users SET citation_email_at = NULL WHERE email = ? AND citation_email_at = ?").bind(e, claimedAt)),
  ];
  if (updates.length) await env.KEYS.batch(updates);
  console.log(`[citation] sent ${sent}, failed ${failed.length}, released ${released.length} (cutoff ${cutoff})`);
  return { status: released.length ? "stopped on a transient error; the rest are back in the queue" : "done", sent, failed: failed.length, released: released.length };
}

/** Counts for the admin route. */
export async function citationStatus(env: Env): Promise<Record<string, unknown>> {
  const cutoff = dayIso(delayDays(env) * 86_400_000);
  const row = await env.KEYS.prepare(`SELECT
      (SELECT count(*) FROM users u WHERE ${ELIGIBLE_WHERE}) AS eligible_now,
      (SELECT count(*) FROM users WHERE citation_email_at IS NOT NULL AND citation_email_error IS NULL) AS sent,
      (SELECT count(*) FROM users WHERE citation_email_error IS NOT NULL) AS failed,
      (SELECT max(citation_email_at) FROM users) AS last_run,
      (SELECT count(*) FROM users WHERE unsubscribed_at IS NOT NULL) AS unsubscribed`).bind(cutoff).first();
  return {
    enabled: enabled(env),
    provider_configured: canSendEmail(env),
    from: env.CITATION_FROM || env.EMAIL_FROM,
    daily_limit: dailyLimit(env),
    delay_days: delayDays(env),
    ...row,
  };
}

/**
 * GET  /unsubscribe?t=…  a page with a button (GET never changes anything: mail scanners follow links).
 * POST /unsubscribe?t=…  records it. Mail clients post "List-Unsubscribe=One-Click" here (RFC 8058).
 */
export async function handleUnsubscribe(req: Request, env: Env): Promise<Response> {
  const token = new URL(req.url).searchParams.get("t") ?? "";
  const valid = token.length >= 16 && token.length <= 64
    ? await env.KEYS.prepare("SELECT email, unsubscribed_at FROM users WHERE unsub_token = ?").bind(token).first<{ email: string; unsubscribed_at: string | null }>()
    : null;
  const headers = { "x-robots-tag": "noindex" };

  if (req.method === "POST") {
    const body = await readBody(req);
    const oneClick = body["List-Unsubscribe"] === "One-Click";
    if (!valid) return oneClick ? json(404, { error: "unknown_link" }) : html(404, messagePage(env, "Link not recognised", "This unsubscribe link is not valid. If you keep getting email from us, reply to it and we will remove you."), headers);
    if (!valid.unsubscribed_at) await env.KEYS.prepare("UPDATE users SET unsubscribed_at = ? WHERE unsub_token = ?").bind(isoNow(), token).run();
    return oneClick ? json(200, { unsubscribed: true }) : html(200, messagePage(env, "Unsubscribed", "Done. We will not send you any more emails like this. Your API key keeps working.", true), headers);
  }

  if (!valid) return html(404, messagePage(env, "Link not recognised", "This unsubscribe link is not valid. If you keep getting email from us, reply to it and we will remove you."), headers);
  if (valid.unsubscribed_at) return html(200, messagePage(env, "Already unsubscribed", "You are already unsubscribed. Your API key keeps working.", true), headers);
  return html(200, unsubscribePage(env, token), headers);
}

function unsubscribePage(env: Env, token: string): string {
  const action = `/unsubscribe?t=${encodeURIComponent(token)}`;
  // messagePage escapes its text, so its button row is swapped for the form.
  return messagePage(env, "Unsubscribe", "Stop emails about citing the India Air Quality Database? Your API key keeps working either way.")
    .replace('<p class="eyebrow">Hmm</p>', '<p class="eyebrow">Email preferences</p>')
    .replace(/<div class="cta">[\s\S]*?<\/div>/, `<div class="cta"><form method="post" action="${escapeHtml(action)}"><button class="btn" type="submit">Unsubscribe</button></form></div>`);
}
