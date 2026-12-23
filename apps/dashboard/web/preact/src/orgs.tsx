import { api, loadMe, type OrgProject } from "/app/api.js";
import { slugify } from "/app/dom.js";
import { go } from "/app/router.js";
import { PRESETS } from "/app/rules.js";
import { state, type Org } from "/app/state.js";
import { projectPath } from "/paths.js";
import { useState } from "preact/hooks";
import { Field, Notice, renderError, type NoticeState } from "./components.js";
import { DataTable } from "./org-sections.js";

/** One click: an organization, a project and a login rule, then open the project. */
async function createSample(): Promise<string> {
  const suffix = Math.random().toString(36).slice(2, 7);
  const { org } = (await api("POST", "/api/orgs", {
    name: "Sample organization",
    slug: `sample-${suffix}`,
  })) as { org: Org };
  const { project } = (await api("POST", `/api/orgs/${org.id}/projects`, {
    name: "Sample app",
    slug: "sample-app",
  })) as { project: OrgProject };
  await api("POST", `/api/orgs/${org.id}/projects/${project.id}/rules`, {
    id: "login-limit",
    routes: ["/api/login"],
    methods: ["POST"],
    algorithm: "sliding_window_counter",
    limit: 5,
    windowMs: 60000,
    burst: 0,
    mode: "enforce",
    penalty: PRESETS.repeat,
  });
  await loadMe();
  return projectPath(org.id, project.id);
}

export function OrgsScreen({ orgs }: { readonly orgs: readonly Org[] }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [edited, setEdited] = useState(false);
  const [slot, setSlot] = useState<NoticeState | null>(null);
  const [guideSlot, setGuideSlot] = useState<NoticeState | null>(null);
  const [busy, setBusy] = useState(false);

  const onSample = async (): Promise<void> => {
    setBusy(true);
    setGuideSlot(null);
    let to: string | undefined;
    try {
      to = await createSample();
    } catch (error) {
      setGuideSlot({ kind: "error", content: renderError(error) });
    }
    setBusy(false);
    if (to !== undefined) go(to);
  };

  const onSubmit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    setSlot(null);
    try {
      const out = (await api("POST", "/api/orgs", { name, slug })) as { org: Org };
      go(`/orgs/${out.org.id}`);
    } catch (error) {
      setSlot({ kind: "error", content: renderError(error) });
    }
  };

  return (
    <>
      <h1>Your organizations</h1>
      <section class="card guide">
        <h2>{orgs.length === 0 ? "Start here" : "How this works"}</h2>
        <ol class="plain">
          <li>
            <b>Organization: </b>
            your team or company. It owns projects and members.
          </li>
          <li>
            <b>Project: </b>
            one app you protect. It has its own API keys, rules and lists.
          </li>
          <li>
            <b>API key: </b>
            what your server sends to Gatekeeper. Shown once, stored only as a hash.
          </li>
          <li>
            <b>Rule: </b>
            the limit, for example 5 login requests a minute. Try it on fake traffic first.
          </li>
        </ol>
        {orgs.length === 0 ? (
          <p>
            The quickest way to see it all: one click creates an organization, a project and a login
            rule that you can open, change and test.
          </p>
        ) : null}
        <div>
          {guideSlot !== null ? <Notice kind={guideSlot.kind}>{guideSlot.content}</Notice> : null}
        </div>
        {orgs.length === 0 ? (
          <div class="actions">
            <button type="button" class="primary" disabled={busy} onClick={() => void onSample()}>
              Set up a sample project for me
            </button>
          </div>
        ) : null}
      </section>
      <section class="card">
        <DataTable
          headers={["Name", "Slug"]}
          rows={state.orgs.map((o) => [
            <a href={`/orgs/${o.id}`}>{o.name}</a>,
            <code>{o.slug}</code>,
          ])}
          emptyText="You are not in an organization yet. Create one below."
        />
      </section>
      <section class="card">
        <h2>Create an organization</h2>
        <form onSubmit={(event) => void onSubmit(event)}>
          <div class="row">
            <Field label="Name">
              <input
                required
                maxLength={120}
                value={name}
                onInput={(event) => {
                  const next = event.currentTarget.value;
                  setName(next);
                  if (!edited) setSlug(slugify(next));
                }}
              />
            </Field>
            <Field label="Slug" hint="(lowercase letters, digits, dashes)">
              <input
                required
                pattern="[a-z0-9][a-z0-9\-]{1,62}"
                value={slug}
                onInput={(event) => {
                  setEdited(true);
                  setSlug(event.currentTarget.value);
                }}
              />
            </Field>
          </div>
          <div>{slot !== null ? <Notice kind={slot.kind}>{slot.content}</Notice> : null}</div>
          <div class="actions">
            <button type="submit" class="primary">
              Create
            </button>
          </div>
        </form>
      </section>
    </>
  );
}
