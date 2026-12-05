# aqi-api gateway (Cloudflare Worker)

Public entry point for the India Air Quality API: API keys in D1, self-serve signup with email
magic links and Turnstile, per-key rate limits, bulk Parquet from R2, and a proxy to the query service.

* Deploy and operations: [../docs/DEPLOY_API.md](../docs/DEPLOY_API.md)
* User-facing docs: [../docs/PUBLIC_API.md](../docs/PUBLIC_API.md)

```bash
npm install
npm run typecheck
npm run migrate:local && npm run dev        # local: http://127.0.0.1:8787 (needs .dev.vars, see .dev.vars.example)
npm run migrate:remote && npm run deploy    # production
npm run tail                                # live logs (verification links when EMAIL_PROVIDER=log)
```

Routes: `/` docs · `/signup` · `/verify` · `/unsubscribe` · `/admin/*` · `/v1/files/<key>` (R2) · `/v1/*` (origin).
Source layout: `src/index.ts` router → `signup.ts`, `admin.ts`, `proxy.ts`; `keys.ts` key store; `pages.ts` HTML; `citation.ts` citation-request email (daily cron).

## Citation-request email

A daily cron (04:30 UTC) emails each user once, `CITATION_DELAY_DAYS` after they first use their key, asking them to
cite the database. At most `CITATION_DAILY_LIMIT` a day (start at 25, max 45), one run a day, so the backlog of
existing users drains over a few weeks. A rejected address is recorded and skipped; a Resend outage puts the rest back for tomorrow.
Operators (owners of an `admin` key) and unsubscribed users are skipped. Mail goes through Resend from the
`airquality.xkdr.org` subdomain, so it never touches the `xkdr.org` root domain's own mail setup. Replies go to `CONTACT_EMAIL`.

Turning it on: verify `airquality.xkdr.org` in Resend, `wrangler secret put RESEND_API_KEY`, set
`EMAIL_PROVIDER = "resend"` and `CITATION_EMAILS = "on"`, run `npm run migrate:remote`, deploy.

```bash
A="Authorization: Bearer $ADMIN_SECRET"
curl -H "$A" https://airquality.xkdr.org/admin/citation                    # status: eligible, sent, unsubscribed
curl -H "$A" https://airquality.xkdr.org/admin/citation/preview > p.html   # the email as HTML
curl -H "$A" -d to=you@example.org https://airquality.xkdr.org/admin/citation/test   # one copy, records nothing
curl -H "$A" -X POST https://airquality.xkdr.org/admin/citation/run        # today's batch now; the 04:30 run then skips
```
