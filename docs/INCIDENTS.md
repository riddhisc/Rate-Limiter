# Incidents from the first deployment

Problems hit while taking Gatekeeper from tests to a live public API, with the cause and the lesson. Each was found with logs and metrics, not guessing.

## 1. The server crashed on start: "Stream isn't writeable"

- **Symptom:** the deploy crashed immediately with `Stream isn't writeable and enableOfflineQueue options is false`.
- **Cause:** the Redis client is deliberately set to fail fast (no offline queue, 100 ms command timeout), so the hot path never waits on a dead Redis. But start-up code sent commands before the connection was ready, and a fail-fast client refuses commands until then. The subscriber connection, copied from the main one, had the same setting.
- **Fix:** wait for the client's `ready` event before sending start-up commands, and give the subscriber its own settings (offline queue on, no retry limit).
- **Lesson:** a setting that is right for the hot path can be wrong for start-up. Test the real start-up against a real Redis, not only the hot path.

## 2. Every call returned 401 `invalid_api_key`

- **Symptom:** a correct-looking key was rejected.
- **How it was found:** `/metrics` showed `gatekeeper_auth_failures_total{reason="unknown"}` rising by one for each attempt. The reason label said the key's hash was not in Redis: the format was fine, and the key was simply never registered.
- **Cause:** the deployed `main.ts` imported the key helper but did not contain the block that registers the bootstrap key at start-up.
- **Fix:** register the key after the server is built and log whether the key has a valid format and how long it is.
- **Lesson:** metrics with a reason label turn "it does not work" into a specific question. Also, the same 401 showed up later because a command-line variable was empty (`%KEY%`); check with `echo` before blaming the server.

## 3. Responses alternated between allow and 403

- **Symptom:** one call returned `allow`, the next `403 project_not_configured`, and so on.
- **Cause:** after Redis held no rules, the live config remembered "no config for this project" for one second to avoid hammering Redis. That short memory branch returned nothing, instead of the bootstrap rules the first call had used.
- **Fix:** make the remembered-miss branch return the bootstrap rules as well.
- **Lesson:** a cache adds a second path through your code. Test the cached path as carefully as the first one.

## 4. The Docker build failed on a file in the wrong package

- **Symptom:** the host's build failed with `Cannot find module 'fastify'` inside `packages/core`.
- **Cause:** a new file that imports Fastify was saved under `packages/core`, which deliberately has no Fastify dependency. It belongs in `apps/api`.
- **Fix:** move the file, build, then push.
- **Lesson:** package boundaries are enforced by the build, which is the point. Chain the build and the push in one command so a failed build stops the push.

## 5. The first request after a quiet spell took a minute

- **Symptom:** the live demo hung, then answered.
- **Cause:** free hosting puts the service to sleep after 15 minutes without traffic.
- **Fix:** the page shows a "waking up" notice after 3 seconds, the load test waits for the first `200` before measuring, and the README says so up front.
- **Lesson:** cold starts are a normal state of a free tier. Say so in the interface, and keep them out of your measurements.
