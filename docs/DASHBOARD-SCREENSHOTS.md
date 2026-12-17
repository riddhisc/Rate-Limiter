# Dashboard screenshots

The website's Dashboard page (`site/dashboard.html`) has six slots. Each shows a placeholder until its file exists, so adding a screenshot is just saving a file with the exact name in `site/assets/dashboard/`. No code change is needed.

Capture from https://gatekeeper-dashboard.onrender.com in a browser window about 1280 pixels wide (16:9 crops best), light theme, zoom 100%.

| File | What to capture |
| --- | --- |
| `01-signup.png` | The "Create your account" form with a made-up address such as `demo@example.com` typed in and the password hidden (do not press Show). |
| `02-two-step-signin.png` | Either the "Set up two-step sign-in" screen with the setup key **blurred**, or the sign-in step asking for the code from the authenticator app. The second is safer. |
| `03-project.png` | A project page for a project named with sample data, showing its sections (API keys, Rules, Allow and deny lists). |
| `04-rule-try-it.png` | A rule with the "Try it first" row: press **Test** and capture the result line ("Simulated 3 clients for one minute ... allowed"). |
| `05-api-key-shown-once.png` | The screen right after creating a key, with the "Copy it now. It is shown once" notice. **Blur the key itself**, then revoke that key afterwards. |
| `06-audit-log.png` | The "Recent changes" table with a few rows (org, project, key and rule changes). |

Use PNG, at most about 400 KB each (crop to the app, not the whole screen).

## Blur or avoid

- Real email addresses, including your own: use `demo@example.com` or blur them (the header shows the signed-in address, so crop it out or blur it).
- API keys and secrets of any kind: keys (`gk_...`), the two-step setup key, recovery codes, session or reset links, `MFA_ENCRYPTION_KEY`, `RESEND_API_KEY`, database URLs.
- User IDs and organization IDs in the address bar or tables, if you do not want them public. The address bar is not needed: crop to the page.
- The Render dashboard (service IDs, environment variables): never include it.
- Browser extras: other tabs, bookmarks, profile photos and notification pop-ups.
- A password shown with the Show button. Keep it hidden.
- The dashboard's own address is already public on the page, so it does not need hiding. Hide it only if you later make the service private.

After capturing, delete any test account data you do not want to keep and revoke any key that appeared on screen.
