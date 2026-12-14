# Publish the SDK to npm

Two packages go out together: `@riddhisc/gatekeeper-core` and `@riddhisc/gatekeeper-sdk` (the SDK needs core). They are published by GitHub Actions with provenance, so each npm page shows which commit and workflow built it.

## What protects a release
- **Only commits on main.** The workflow fails when the tagged commit is not an ancestor of `origin/main`, so a tag on an unreviewed branch cannot publish.
- **A person approves it.** The job runs in the GitHub environment `npm-publish`, which waits for a required reviewer.
- **No long-lived secret (when set up).** With npm trusted publishing, GitHub proves to npm which workflow is running and npm accepts it for that one run. There is no token to steal. The `NPM_TOKEN` secret is only a fallback.
- **The packed files are checked first.** Before anything is published the workflow packs both packages and fails if a `package.json` still contains `workspace:`, if the package holds source, tests, `.env` files or source maps with absolute paths, or if the SDK does not depend on exactly the core version released with it (`scripts/check-packs.mjs`, which also tests itself).
- **Actions are pinned** to full commit IDs, kept fresh by Dependabot.

## One-time setup
1. **Two-factor authentication** on your npm account (npmjs.com, Account, Two-Factor Authentication), set to "Authorization and publishing".
2. **The approval gate.** GitHub repository Settings, Environments, New environment, name `npm-publish`. Tick **Required reviewers** and add yourself. Under "Deployment branches and tags" choose "Selected branches and tags" and add the tag rule `npm-v*`.
3. **Trusted publishing, once for each package.** On npmjs.com open the package, Settings, **Trusted Publisher**, choose GitHub Actions, and enter:
   - Organization or user: `riddhisc`
   - Repository: `Rate-Limiter`
   - Workflow filename: `publish-npm.yml`
   - Environment name: `npm-publish`

   Do this for `@riddhisc/gatekeeper-core` and `@riddhisc/gatekeeper-sdk`. Trusted publishing needs npm 11.5.1 or newer and a GitHub-hosted runner; the workflow installs that npm version itself.
4. **Fallback token (optional).** If trusted publishing is not set up yet, the workflow uses the `NPM_TOKEN` repository secret instead: a granular token with read and write access to `@riddhisc`, expiry 90 days or less, and "Bypass two-factor authentication" ticked (CI cannot type a code). Add it under repository Settings, Secrets and variables, Actions. Once one release has worked through trusted publishing, **delete the secret** and revoke the token on npmjs.com.

## Each release
1. Change `version` in `packages/core/package.json` and `packages/sdk-js/package.json` to the same number (for example `0.1.1`). Merge to main with CI green.
2. Tag the commit **on main** and push the tag: `git checkout main && git pull && git tag npm-v0.1.1 && git push origin npm-v0.1.1`.
3. Open the `publish-npm` run and approve the `npm-publish` deployment when GitHub asks.
4. The run stops early, before publishing, if the commit is not on main, if the tag and the two versions disagree, or if a packed file check fails.
5. Check npmjs.com: both packages show a "Provenance" badge. If the release used trusted publishing, the badge also says so.
6. Test from a blank folder: `npm init -y && npm install @riddhisc/gatekeeper-sdk`, then import it.

## If something goes wrong
- **"is not on main":** the tag points at a commit that is not in main's history (for example a squash-merged branch). Delete the tag (`git push origin :refs/tags/npm-v0.1.1`), tag the commit on main, and push again.
- **The run waits and nothing happens:** it is waiting for your approval in the `npm-publish` environment.
- **A packed-file check failed:** the message names the file. Fix `files` in that package's `package.json` or the build, merge, and tag again. Nothing was published.
- **403 or "two-factor authentication ... is required":** with the fallback token, it was created without "Bypass two-factor authentication" or is not scoped to `@riddhisc`; make a new one and update the secret. With trusted publishing, check that the repository, workflow filename and environment name on npmjs.com match exactly, for both packages.
- **ENEEDAUTH or "Unable to authenticate":** neither trusted publishing nor the token worked. Set up one of them (see above).
- **Core published but the SDK failed:** fix the cause and publish again with the next patch version. A published version can never be overwritten.
- **A bad version is out:** `npm deprecate @riddhisc/gatekeeper-sdk@0.1.1 "use 0.1.2"`, then release a fix. Unpublishing is only possible for 72 hours and breaks anyone who installed it, so avoid it.
- **Token leaked:** revoke it on npmjs.com straight away and create a new one (or finish moving to trusted publishing and delete it).
