/* The one place the site's addresses live. Scripts import them from here. The pages carry the same
   values as plain text (a policy tag cannot import anything), and `node scripts/site-config.mjs`
   rewrites every page from this file; `pnpm lint` fails when a page is out of step.
   To move the app or the API to a new address: change the value here, run that script, and follow
   docs/runbooks/custom-domain.md for the order. */

/** Where this site is served. */
export const SITE_ORIGIN = "https://gatekeeper.riddhichavan.com";
/** The dashboard app: sign in, create account and the demo workspace live here. */
export const APP_ORIGIN = "https://gatekeeper-app.riddhichavan.com";
/** The old app address. It stays in the pages' connect-src only for the rollback window; set it to
    null when the window ends. No link or script may use it. */
export const OLD_APP_ORIGIN = "https://gatekeeper-dashboard.onrender.com";
/** The rate-limit API that the live demo, the replay and the API docs call. */
export const API_ORIGIN = "https://gatekeeper-api-f0xw.onrender.com";
