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

shows `riddhisc.github.io`. In Settings, Pages, wait for the DNS check to pass, then tick Enforce HTTPS (the certificate can take up to an hour). Open `https://gatekeeper.riddhichavan.com`. The pages load, but the header will show an "API unreachable" chip until Step 5 and the code change, because the API does not yet allow this origin.

## Step 5: the settings that must change (in this order)

Order matters because each setting checks the address of the one before it.

1. **API: allow the new site origin, keeping the old one.** Render, API service, Environment:
   `CORS_ORIGINS=https://gatekeeper.riddhichavan.com,https://riddhisc.github.io`
   Both stay listed until the rollback window ends. Check: from the new site, no "API unreachable" chip appears in the header (an online service shows no chip); a look-alike origin still gets no CORS headers.
2. **Dashboard: its own address, as a list of two.** Render, dashboard service, Environment:
   `DASHBOARD_ORIGIN=https://gatekeeper-app.riddhichavan.com,https://gatekeeper-dashboard.onrender.com`
   Only set this **after** the dashboard code that reads a list is live (see "Switching the dashboard" below): the older code compares the whole value to the browser's origin and would refuse every write on both addresses. Each entry is exact: scheme and host in lower case, no trailing slash, no path, no spaces, no wildcard, at most three entries. A write is accepted only when its `Origin` equals one entry exactly. The first entry is the one used in emailed links. When the rollback window ends, set it to the new address alone.
3. **Dashboard: the sender.** Only after Resend says Verified:
   `EMAIL_FROM=Gatekeeper <no-reply@send.riddhichavan.com>`
4. **Redeploy both services**, then run the checklist below.

### Cookies

The session cookie is `__Host-gk_session`. A `__Host-` cookie must be Secure, have Path `/` and **no Domain**, which makes it belong to exactly one host. So:

- Moving to `gatekeeper-app.riddhichavan.com` means a new host and a fresh sign-in. Sessions on the old address do not carry over (nothing breaks, people just sign in again).
- The cookie is never sent to `riddhichavan.com`, the portfolio or any other subdomain, and the portfolio can never read it. Do not add a `Domain=riddhichavan.com` attribute, and do not loosen the `__Host-` prefix, to "share" sign-in across subdomains. That would be a security regression (ADR-017, ADR-018).
- The dashboard never relies on the site for sign-in: the site is static and has no login form.

## Switching the dashboard (the exact order)

The dashboard part of Step 6 is one pull request (`feat/dashboard-custom-domain`). It does two things: the dashboard accepts a short list of exact origins in `DASHBOARD_ORIGIN`, and every dashboard link on the site, the warm-up chips and the content security policy point at `https://gatekeeper-app.riddhichavan.com`. The old `https://gatekeeper-dashboard.onrender.com` stays in `connect-src` and in `DASHBOARD_ORIGIN` for the rollback window, and nowhere else.

Before merging:

1. In Render, the dashboard's custom domain shows **Verified** with a certificate, and `https://gatekeeper-app.riddhichavan.com/healthz` answers. If not, wait: the site would otherwise send visitors to an address that does not work yet.
2. Look at the current `DASHBOARD_ORIGIN` in Render. It must be exactly `https://gatekeeper-dashboard.onrender.com`: lower case, no trailing slash, no spaces. The new code refuses a malformed value at start (the log names the entry), and a failed start leaves the previous deploy running.
3. The pull request's checks are green.

Then, in this order:

1. **Merge.** Two deploys start: GitHub Pages (the site, about a minute or two) and Render (the dashboard image, a few minutes).
2. **Wait until Render shows the dashboard deploy of the merge commit as Live.** `DASHBOARD_ORIGIN` is still the old single value, so the old address behaves exactly as before.
3. **At once, set `DASHBOARD_ORIGIN` to the list** (`https://gatekeeper-app.riddhichavan.com,https://gatekeeper-dashboard.onrender.com`) and save with a deploy. The restart takes a minute or two.
4. **Check:** open the site in a private window, press "Try the live dashboard", and confirm a guest session starts on `gatekeeper-app.riddhichavan.com`. Sign-up and sign-in on the new address now work, emailed links point at the new address, and the old address still works.

**The broken window.** The site starts sending visitors to the new address as soon as Pages finishes (step 1), but the new address refuses writes (guest start, sign-in, sign-up) until step 3 has restarted the dashboard. With the Render build time and restart that is a few minutes, ten at most. Reading pages on the new address works the whole time, and the old address never breaks. A list in `DASHBOARD_ORIGIN` is what makes the old address safe to keep during the rollback; on its own it cannot close the gap between the site switching and the dashboard accepting the new origin, because the setting can only be changed to a list once the code that reads a list is running. To close the gap completely, merge the dashboard commit first, set the list, and merge the link changes second (two pull requests).

### Old page links, and `LEGACY_HOSTS`

The app now uses plain paths (`/sign-in`, `/sign-up`, `/demo`, `/dashboard`, `/orgs/...`) instead of `#/...` links. Old `#/` links, and old emailed links (`#/verify?token=...`, `#/reset?token=...`), still work for at least one release: the page upgrades them in the browser. New emailed links put the token in the **fragment** (`/verify-email#token=...`, `/reset-password#token=...`), so it is never sent to the server or in a Referer header, and the page removes it from the address bar after reading it.

`LEGACY_HOSTS` is optional and empty by default. It is a comma-separated list of exact host names (no scheme, port, path or wildcard, at most three). A `GET` or `HEAD` page request whose `Host` is listed gets a `308` to the same path on the first `DASHBOARD_ORIGIN` entry. `/api/*`, `/healthz` and every write are never redirected, so sign-in on the old address behaves as before. When the rollback window ends:

1. Set `LEGACY_HOSTS=gatekeeper-dashboard.onrender.com` on the dashboard service and deploy. Open `https://gatekeeper-dashboard.onrender.com/sign-in` and check it lands on the new address.
2. Later, once nobody needs the old address, set `DASHBOARD_ORIGIN` to the new address alone, and in Render turn off the default `onrender.com` subdomain for the dashboard service.

To undo, clear `LEGACY_HOSTS` and redeploy.

When the rollback window ends, in one later pull request: remove the old address from `connect-src` on every page and in `scripts/check-site.mjs`, then set `DASHBOARD_ORIGIN` to the new address alone.

## Move the API to gatekeeper-api.riddhichavan.com

Do this only after the site and the app are on their own addresses. The API keeps answering on `https://gatekeeper-api-f0xw.onrender.com` the whole time, so nothing here can break the live demo if you stop halfway. The API address now lives in one place on the site: `API_ORIGIN` in `site/assets/config.js`.

`CORS_ORIGINS` on the API does **not** change: it lists the origins of the **site** (`https://gatekeeper.riddhichavan.com,https://riddhisc.github.io`), not of the API itself. The dashboard's `DASHBOARD_ORIGIN` does not change either.

In this order:

1. **BigRock:** add one record. Type CNAME, host `gatekeeper-api`, value `gatekeeper-api-f0xw.onrender.com`. Look first for an existing `gatekeeper-api` record and stop if there is one.
2. **Render, API service, Settings, Custom Domains:** add `gatekeeper-api.riddhichavan.com`, press Verify, and wait for the certificate.
3. **Check** `curl https://gatekeeper-api.riddhichavan.com/healthz` answers `ok`, and `curl -s -H "Origin: https://gatekeeper.riddhichavan.com" -D - -o /dev/null https://gatekeeper-api.riddhichavan.com/healthz` shows `access-control-allow-origin: https://gatekeeper.riddhichavan.com`.
4. **One pull request:** set `API_ORIGIN` in `site/assets/config.js` to the new address and run `node scripts/site-config.mjs`. That rewrites the content security policy `connect-src`, the API-docs link and the curl samples on every page. Then change the `SITE_URL`/API default in `apps/api/src/openapi.ts` if it names the API, run `node scripts/gen-openapi-snapshot.mjs`, and change `.github/workflows/keep-warm.yml`. Run `pnpm lint` and `pnpm test:site` (`scripts/check-site.mjs` fails when a page is out of step with the config).
5. **Merge**, wait for Pages, and run the checklist: live demo, Attack lab, Replay and API docs "Try it" all work from the site.
6. The old onrender address keeps working for anyone with it bookmarked, but no page lists it after step 4.

Rollback: set `API_ORIGIN` back to `https://gatekeeper-api-f0xw.onrender.com`, run `node scripts/site-config.mjs`, merge. The old address never stopped working. Remove the Render custom domain and the BigRock record afterwards.

## Step 6: the rest of the code change (a separate pull request, after the checklist passes)

The dashboard part above is done. These places still name the old addresses; change them in their own pull request, keep the old origins listed alongside the new ones for the rollback window, and run `pnpm lint` and `pnpm test:site`:

- the API address on the site: `connect-src` on every page, `site/assets/warmup-core.js`, `api-docs-core.js`, `live-status.js`, `live.js`, `replay.js`
- `apps/api/src/cors.ts` default origins and `apps/api/src/openapi.ts` `SITE_URL` default; then regenerate the snapshot (`node scripts/gen-openapi-snapshot.mjs`)
- `.github/workflows/keep-warm.yml`, `render.yaml` comments
- the links in `README.md` and `docs/`
- `packages/sdk-js/package.json` and `packages/core/package.json` homepage fields

## Checklist after the move

- [ ] `https://gatekeeper.riddhichavan.com` loads, with a valid certificate, and `http://` redirects to `https://`
- [ ] `https://gatekeeper-api.riddhichavan.com/healthz` and `/readyz` answer
- [ ] `https://gatekeeper-app.riddhichavan.com` loads the welcome page
- [ ] From the new site, any "waking up" chip goes away by itself and no "unreachable" chip stays, and the live demo, Attack lab and API docs Try it all work
- [ ] "Try the live dashboard" starts a guest session on the new dashboard address, and sign-in works there
- [ ] Every dashboard link on the site goes to `gatekeeper-app.riddhichavan.com`; the header of the dashboard links back to `gatekeeper.riddhichavan.com`
- [ ] The old dashboard address still loads and still accepts a sign-in (until the rollback window ends)
- [ ] Sign up, then the verification email arrives from `no-reply@send.riddhichavan.com` and its link opens the new dashboard address
- [ ] The email headers show SPF and DKIM as pass (open the message source in your mail client)
- [ ] The session cookie in the browser tools is `__Host-gk_session` on `gatekeeper-app.riddhichavan.com` only
- [ ] A request from a made-up origin to the API gets no `access-control-allow-origin`
- [ ] **The portfolio at `https://riddhichavan.com` still loads, and mail on the root domain still sends and receives**
- [ ] The old onrender and github.io addresses still load (until you decide to retire them)

## Rollback

Everything was added, so going back is removing what was added, and the old addresses never stopped working.

1. Put the old values back in Render: `DASHBOARD_ORIGIN=https://gatekeeper-dashboard.onrender.com` (the list can stay as it is: it still accepts the old address), `CORS_ORIGINS` back to `https://riddhisc.github.io` only, `EMAIL_FROM` back to `Gatekeeper <onboarding@resend.dev>`. Redeploy.
2. In GitHub Pages, clear the custom domain. In Render, remove the two custom domains.
3. Only then delete the records this runbook added in BigRock (the three CNAMEs, the three Resend records, and the optional GitHub verification TXT). Delete nothing else.
4. If the code pull request was merged, revert it.

## What I could not check

This runbook was written without access to the BigRock, Render, Resend or GitHub screens, and without running any DNS lookups. The field names, the exact Resend values, and how long certificates take are expectations to compare with what you see, not facts. Anything that differs from this page is a reason to stop and ask, not to improvise.
