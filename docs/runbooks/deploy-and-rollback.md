# Runbook: a deploy failed or broke something

## Before you push

Run the checks locally. They catch most failures:

```bash
pnpm --filter @gatekeeper/api build
pnpm verify
```

## A deploy fails to build

1. Open the deploy log on the host and read the first error, not the last.
2. A TypeScript error naming a package you did not mean to touch usually means a file is in the wrong package. Example: a file that imports `fastify` placed in `packages/core`, which has no Fastify dependency, fails the build there.
3. Fix it and push again. The previous version keeps serving traffic while a new build fails.

## A deploy succeeds but behaves badly

1. Check `GET /healthz` and `GET /readyz`, then a real `POST /v1/check`.
2. Look at the logs for crashes at startup. The first lines show missing settings (`KEY_PEPPER`, `CHALLENGE_SECRET`) and Redis connection errors.
3. If users are affected, roll back first and investigate after:
   - On the host, open the service's deploys list, choose the last good deploy and roll back to it.
   - Or revert in git: `git revert <bad commit>` then `git push`. The host redeploys the reverted code.
4. Confirm with `/readyz` and a test check.

## Settings changes

Changing a setting in the host's dashboard does not rebuild the code, but the service restarts. If a service ignores a new push, check that automatic deploys are on for the branch.

## Free hosting notes

- A free web service sleeps after 15 minutes without traffic, and the first request takes about a minute.
- A free Redis can be reset. See [redis-down.md](redis-down.md).
