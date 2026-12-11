# Publish the SDK to npm

Two packages go out together: `@riddhisc/gatekeeper-core` and `@riddhisc/gatekeeper-sdk` (the SDK needs core). They are published by GitHub Actions with provenance, so each npm page shows which commit and workflow built it.

## One-time setup
1. **Turn on two-factor authentication** for your npm account (npmjs.com, Account, Two-Factor Authentication). Choose "Authorization and publishing" so a stolen password alone cannot publish.
2. **Create an access token** (npmjs.com, Access Tokens, Generate New Token, Granular). Give it read and write access to the `@riddhisc` packages, an expiry of 90 days or less, and nothing else. Granular tokens can publish from CI when 2FA is on.
3. **Add it to GitHub:** repository Settings, Secrets and variables, Actions, New repository secret, name `NPM_TOKEN`. Never put it in a file.
4. **First time only:** the `@riddhisc` scope is your username, so it already exists. The packages are created by the first publish. `publishConfig.access` is `public`, otherwise npm would refuse a free scoped package.

## Each release
1. Change `version` in `packages/core/package.json` and `packages/sdk-js/package.json` to the same number (for example `0.1.1`). Commit and push to main with CI green.
2. Tag and push: `git tag npm-v0.1.1 && git push origin npm-v0.1.1`.
3. Watch the `publish-npm` run. It stops early if the tag and the two versions disagree.
4. Check npmjs.com: both packages show a "Provenance" badge.
5. Test from a blank folder: `npm init -y && npm install @riddhisc/gatekeeper-sdk`, then import it.

## If something goes wrong
- **403 "you do not have permission":** the token is missing, expired or not scoped to `@riddhisc`. Make a new one and update the secret.
- **Core published but the SDK failed:** fix the cause and publish again with the next patch version. A published version can never be overwritten.
- **A bad version is out:** `npm deprecate @riddhisc/gatekeeper-sdk@0.1.1 "use 0.1.2"`, then release a fix. Unpublishing is only possible for 72 hours and breaks anyone who installed it, so avoid it.
- **Token leaked:** revoke it on npmjs.com straight away and create a new one.
