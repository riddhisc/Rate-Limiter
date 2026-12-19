# Runbook: move Gatekeeper to riddhichavan.com subdomains

This runbook prepares the move. Nothing in it has been done yet: no DNS record has been added and nothing has been bought. Every step only **adds** something, so the old addresses keep working the whole time and the portfolio at `riddhichavan.com` is never touched.

| Part | Today | After the move |
| --- | --- | --- |
| Site (GitHub Pages) | `https://riddhisc.github.io/Rate-Limiter/` | `https://gatekeeper.riddhichavan.com` |
| Dashboard (Render) | `https://gatekeeper-dashboard.onrender.com` | `https://gatekeeper-app.riddhichavan.com` |
| API (Render) | `https://gatekeeper-api-f0xw.onrender.com` | `https://gatekeeper-api.riddhichavan.com` |
| Email sender | `Gatekeeper <onboarding@resend.dev>` | `Gatekeeper <no-reply@send.riddhichavan.com>` |

DNS is managed at BigRock (name servers `dns1` to `dns4.bigrock.in`). Records are edited under Orders, `riddhichavan.com`, DNS Records. Do not change the name servers. The root domain, `www`, the portfolio and any mailbox on the root domain are not part of this runbook.

## Rules for the whole runbook

1. **Add only.** If a record with the same host already exists, stop and look at it before doing anything. Never edit or delete a record that is not listed here.
2. **Look before adding.** In BigRock, search the DNS list for these hosts: `gatekeeper`, `gatekeeper-app`, `gatekeeper-api`, `send`, `resend._domainkey.send`, and any wildcard (`*`). Write down what is there. An existing wildcard does not block the new records (a specific host wins), but note it.
3. **One record, one check.** Add a record, check it, then move on.
4. **Values from the dashboards.** Render and Resend show the exact values when you add the domain. Copy those. The tables below show the shape you should expect, and a mismatch means stop and compare.

BigRock's host field normally takes only the part before the domain (`gatekeeper`, not `gatekeeper.riddhichavan.com`), and a CNAME value is a full hostname. If the screen shows a different layout, follow the screen and keep the meaning the same.

## Step 1: API address

In Render, open the API service, Settings, Custom Domains, add `gatekeeper-api.riddhichavan.com`. Render shows the CNAME target.

| Type | Host | Value |
| --- | --- | --- |
| CNAME | `gatekeeper-api` | `gatekeeper-api-f0xw.onrender.com` |

Check: wait a few minutes, then

```bash
nslookup -type=CNAME gatekeeper-api.riddhichavan.com
```

should show the target above. In Render, press Verify. When Render says the certificate is issued:

```bash
curl https://gatekeeper-api.riddhichavan.com/healthz
```

must answer `ok`. The free service can take about a minute to wake first.

## Step 2: dashboard address

Same in Render for the dashboard service: add `gatekeeper-app.riddhichavan.com`.

| Type | Host | Value |
| --- | --- | --- |
| CNAME | `gatekeeper-app` | `gatekeeper-dashboard.onrender.com` |

Check the same way. `https://gatekeeper-app.riddhichavan.com/healthz` must answer. The sign-in page loads, but do not sign in yet: until Step 5 the dashboard still expects its old address and refuses writes from the new one.

## Step 3: email on a subdomain

In Resend, Domains, Add Domain, enter `send.riddhichavan.com` (a subdomain, so mail on the root domain is untouched). Resend shows three records. Expect this shape, and copy the exact values from Resend, especially the long DKIM key:

| Type | Host | Value | Priority |
| --- | --- | --- | --- |
| TXT | `resend._domainkey.send` | the `p=...` key Resend shows | |
| MX | `send` | the feedback address Resend shows (an `amazonses.com` host) | 10 |
| TXT | `send` | `v=spf1 include:amazonses.com ~all` (as Resend shows it) | |

These live on the `send` subdomain only. They do not touch the SPF, MX or DKIM of the root domain. Do not add or change `_dmarc` for this runbook.

Check: add one record at a time, then press Verify in Resend. Every row must say Verified. Do not set `EMAIL_FROM` until the whole domain says Verified. Until then, sign-up emails only reach the owner's own address (Resend's rule for unverified domains).

## Step 4: the site address

The site is served by GitHub Pages from this repository's Pages workflow.

| Type | Host | Value |
| --- | --- | --- |
| CNAME | `gatekeeper` | `riddhisc.github.io` |

Recommended first: verify the domain with GitHub so nobody else can claim the subdomain. In GitHub, your account Settings, Pages, Add a domain, `riddhichavan.com`. GitHub shows a TXT record named like `_github-pages-challenge-riddhisc`; add exactly that one (TXT only, nothing else changes) and press Verify.

Then in this repository: Settings, Pages, Custom domain, enter `gatekeeper.riddhichavan.com`, Save. The site is deployed by a workflow, so no `CNAME` file is needed in the repository.

Check:

```bash
nslookup -type=CNAME gatekeeper.riddhichavan.com
```

shows `riddhisc.github.io`. In Settings, Pages, wait for the DNS check to pass, then tick Enforce HTTPS (the certificate can take up to an hour). Open `https://gatekeeper.riddhichavan.com`. The pages load, but the live status chips will say unreachable until Step 5 and the code change, because the API does not yet allow this origin.

## Step 5: the settings that must change (in this order)

Order matters because each setting checks the address of the one before it.

1. **API: allow the new site origin, keeping the old one.** Render, API service, Environment:
   `CORS_ORIGINS=https://gatekeeper.riddhichavan.com,https://riddhisc.github.io`
   Both stay listed until the rollback window ends. Check: from the new site, the status chip for the API turns green; a look-alike origin still gets no CORS headers.
2. **Dashboard: its own address.** Render, dashboard service, Environment:
   `DASHBOARD_ORIGIN=https://gatekeeper-app.riddhichavan.com`
   The value is exact: scheme and host, no trailing slash, no path. Writes from any other origin are refused by design, so after this the old onrender address of the dashboard can read but not write. That is expected.
3. **Dashboard: the sender.** Only after Resend says Verified:
   `EMAIL_FROM=Gatekeeper <no-reply@send.riddhichavan.com>`
4. **Redeploy both services**, then run the checklist below.

### Cookies

The session cookie is `__Host-gk_session`. A `__Host-` cookie must be Secure, have Path `/` and **no Domain**, which makes it belong to exactly one host. So:

- Moving to `gatekeeper-app.riddhichavan.com` means a new host and a fresh sign-in. Sessions on the old address do not carry over (nothing breaks, people just sign in again).
- The cookie is never sent to `riddhichavan.com`, the portfolio or any other subdomain, and the portfolio can never read it. Do not add a `Domain=riddhichavan.com` attribute, and do not loosen the `__Host-` prefix, to "share" sign-in across subdomains. That would be a security regression (ADR-017, ADR-018).
- The dashboard never relies on the site for sign-in: the site is static and has no login form.

## Step 6: the code change (a separate pull request, after the checklist passes)

These places still name the old addresses. Change them in one pull request, keep the old origins listed alongside the new ones for the rollback window, and run `pnpm lint` and `pnpm test:site`:

- the content security policy `connect-src` on every page in `site/` (it must list exactly the API and dashboard origins, nothing broader)
- `site/assets/warmup-core.js`, `api-docs-core.js`, `live-status.js`, `live.js`, `replay.js` (the API and dashboard addresses)
- `apps/api/src/cors.ts` default origins and `apps/api/src/openapi.ts` `SITE_URL` default; then regenerate the snapshot (`node scripts/gen-openapi-snapshot.mjs`)
- `.github/workflows/keep-warm.yml`, `scripts/check-site.mjs`, `render.yaml` comments
- the links in `README.md`, `docs/` and `apps/dashboard/public/app.js` ("Back to the Gatekeeper site")
- `packages/sdk-js/package.json` and `packages/core/package.json` homepage fields

## Checklist after the move

- [ ] `https://gatekeeper.riddhichavan.com` loads, with a valid certificate, and `http://` redirects to `https://`
- [ ] `https://gatekeeper-api.riddhichavan.com/healthz` and `/readyz` answer
- [ ] `https://gatekeeper-app.riddhichavan.com` loads the welcome page
- [ ] From the new site, the API and dashboard chips go from waking up to online, and the live demo, Attack lab and API docs Try it all work
- [ ] "Try the live dashboard" starts a guest session on the new dashboard address
- [ ] Sign up, then the verification email arrives from `no-reply@send.riddhichavan.com` and its link opens the new dashboard address
- [ ] The email headers show SPF and DKIM as pass (open the message source in your mail client)
- [ ] The session cookie in the browser tools is `__Host-gk_session` on `gatekeeper-app.riddhichavan.com` only
- [ ] A request from a made-up origin to the API gets no `access-control-allow-origin`
- [ ] **The portfolio at `https://riddhichavan.com` still loads, and mail on the root domain still sends and receives**
- [ ] The old onrender and github.io addresses still load (until you decide to retire them)

## Rollback

Everything was added, so going back is removing what was added, and the old addresses never stopped working.

1. Put the old values back in Render: `DASHBOARD_ORIGIN=https://gatekeeper-dashboard.onrender.com`, `CORS_ORIGINS` back to `https://riddhisc.github.io` only, `EMAIL_FROM` back to `Gatekeeper <onboarding@resend.dev>`. Redeploy.
2. In GitHub Pages, clear the custom domain. In Render, remove the two custom domains.
3. Only then delete the records this runbook added in BigRock (the three CNAMEs, the three Resend records, and the optional GitHub verification TXT). Delete nothing else.
4. If the code pull request was merged, revert it.

## What I could not check

This runbook was written without access to the BigRock, Render, Resend or GitHub screens, and without running any DNS lookups. The field names, the exact Resend values, and how long certificates take are expectations to compare with what you see, not facts. Anything that differs from this page is a reason to stop and ask, not to improvise.
