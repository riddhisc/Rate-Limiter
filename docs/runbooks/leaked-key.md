# Runbook: an API key has leaked

## What is at risk

An API key lets its holder call `POST /v1/check` for the key's project, with the key's scopes. It cannot read rules or other tenants' data. The risk is misuse of that project's allowance and noise in its decisions, not a breach of the stored data.

Keys are stored only as an HMAC-SHA256 hash with a server-side pepper, so the database never holds a usable key.

## Steps for a customer key

1. Issue a replacement key and give it to the customer.
2. Revoke the leaked key. Revocation takes effect in under 5 seconds, even with the 30 second auth cache (this is tested).
3. Check `gatekeeper_auth_failures_total` for a rise in `revoked` after revoking: it shows the leaked key is still being tried.
4. Find where it leaked (a public repository, a log, a screenshot) and remove it there too. Revoking does not undo a public post.

## Steps for the demo key on the public site

The demo key is public on purpose, and can only call the rate limited `demo` project. If you still want to replace it:

1. Make a new key, in the right format (`gk_test_` plus 8 letters or digits plus a 32 character secret):

   ```bash
   node -e "const c=require('crypto');const id=c.randomBytes(6).toString('hex').slice(0,8);console.log('gk_test_'+id+'_'+c.randomBytes(24).toString('base64url'))"
   ```

2. Put it in the host's `BOOTSTRAP_API_KEY` setting and redeploy.
3. Because keys are hashed with the pepper, changing `KEY_PEPPER` too makes every old key stop working at once (and the new bootstrap key is registered under the new pepper). Do this when you want a clean break.
4. Update the key in `site/index.html` and push, so the live demo uses the new one.

## Known gap

The bootstrap key's record stays in Redis after you change the setting, so an old bootstrap key keeps working until it is revoked or the pepper changes. A startup setting to revoke named keys would close this.
