import { type AuditEntry, type OrgProject } from "/app/api.js";
import { API_URL } from "/app/config.js";
import { when } from "/app/dom.js";
import { describeRule, type Rule } from "/app/rules.js";
import { signedIn, type Org } from "/app/state.js";
import { projectPath } from "/paths.js";
import { useState } from "preact/hooks";
import { Notice } from "./components.js";
import { Crumbs, DataTable } from "./org-sections.js";

export interface OverviewKey {
  prefix: string;
  status: string;
}

export interface OverviewLists {
  allowlist: unknown[];
  denylist: unknown[];
}

/** The command a person runs to ask Gatekeeper about one request. The key is a placeholder, never a real key. */
function curlCommand(): string {
  return [
    `curl -X POST ${API_URL}/v1/check \\`,
    '  -H "Authorization: Bearer YOUR_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"subject":{"type":"user","value":"test"},"route":"/api/login","method":"POST"}'`,
  ].join("\n");
}

/**
 * Says plainly that this screen shows no request counts, and how to make some. The dashboard has no
 * per-project allow and deny numbers to read, so nothing here is estimated or filled in.
 */
function ActivityCard({ keys }: { readonly keys: readonly OverviewKey[] }) {
  const command = curlCommand();
  const [status, setStatus] = useState("");
  const active = keys.find((k) => k.status === "active");

  const copyCommand = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      setStatus(" Copied.");
    } catch {
      setStatus(" Could not copy; select the text and copy it.");
    }
  };

  return (
    <section class="card">
      <h2>Send a request to see activity</h2>
      <p class="muted">
        {
          "This screen does not count requests yet. Ask Gatekeeper about one with the command below, and the answer comes back at once: "
        }
        <code>allow</code>
        {", "}
        <code>deny</code>
        {" or "}
        <code>challenge</code>
        {". Run it more often than a rule allows and it turns to deny."}
      </p>
      {active !== undefined ? (
        <p class="muted">
          {"Put one of this project's keys in place of YOUR_API_KEY. It starts with "}
          <code>{`${active.prefix}…`}</code>
          {" and was shown once when you made it."}
        </p>
      ) : (
        <p class="muted">
          This project has no active key yet. Make one on the Keys screen first, then use it in
          place of YOUR_API_KEY.
        </p>
      )}
      <pre class="code">{command}</pre>
      <div class="actions">
        <button type="button" onClick={() => void copyCommand()}>
          Copy the command
        </button>
        <span class="muted" role="status">
          {status}
        </span>
      </div>
      <p class="muted">
        The first call can take a minute while the free server wakes up. Changes you make here reach
        the API within seconds.
      </p>
    </section>
  );
}

function StatCard({
  label,
  value,
  detail,
  href,
}: {
  readonly label: string;
  readonly value: number;
  readonly detail: string;
  readonly href: string;
}) {
  return (
    <a class="stat" href={href}>
      <span class="stat-label">{label}</span>
      <b class="stat-value">{String(value)}</b>
      <span class="muted">{detail}</span>
    </a>
  );
}

export function OverviewScreen({
  orgId,
  org,
  project,
  role,
  rules,
  keys,
  lists,
  auditEntries,
}: {
  readonly orgId: string;
  readonly org: Org;
  readonly project: OrgProject;
  readonly role: string;
  readonly rules: readonly Rule[];
  readonly keys: readonly OverviewKey[];
  readonly lists: OverviewLists;
  readonly auditEntries: readonly AuditEntry[] | null;
}) {
  const guest = signedIn().guest !== undefined;
  const here = projectPath(orgId, project.id);
  const activeKeys = keys.filter((k) => k.status === "active").length;
  const entries = lists.allowlist.length + lists.denylist.length;

  return (
    <>
      <Crumbs
        items={[
          <a href="/orgs">Organizations</a>,
          <a href={`/orgs/${orgId}`}>{org.name}</a>,
          project.name,
        ]}
      />
      <h1>Overview</h1>
      <p class="muted">
        {project.name}
        {" · your role: "}
        <span class="pill">{role}</span>{" "}
        {guest ? <span class="pill sample">Sample data</span> : null}{" "}
        <a href={`${here}/settings`}>Project settings</a>
      </p>
      {guest ? (
        <Notice kind="warn">
          This is a sample workspace made for you. It works like a real one, and all of it is
          deleted after the demo hour.
        </Notice>
      ) : null}
      <div class="stats">
        <StatCard
          label="Rules"
          value={rules.length}
          detail={rules.length === 1 ? "rule is set" : "rules are set"}
          href={`${here}/rules`}
        />
        <StatCard
          label="API keys"
          value={activeKeys}
          detail={activeKeys === 1 ? "active key" : "active keys"}
          href={`${here}/keys`}
        />
        <StatCard
          label="List entries"
          value={entries}
          detail={`${String(lists.allowlist.length)} allowed, ${String(lists.denylist.length)} denied`}
          href={`${here}/lists`}
        />
      </div>
      <section class="card">
        <h2>Rules</h2>
        <DataTable
          headers={["Rule", "Limit", "Mode"]}
          rows={rules
            .slice(0, 5)
            .map((r) => [
              <strong>{r.key}</strong>,
              `${r.spec.algorithm.replaceAll("_", " ")}: ${describeRule(r.spec)}`,
              r.spec.mode === "dry_run" ? <span class="pill">trial</span> : "enforcing",
            ])}
          emptyText="No rules yet. Add one on the Rules screen."
        />
        {rules.length > 5 ? (
          <p class="muted">
            <a href={`${here}/rules`}>{`All ${String(rules.length)} rules`}</a>
          </p>
        ) : null}
      </section>
      <ActivityCard keys={keys} />
      {auditEntries === null ? null : (
        <section class="card">
          <h2>Latest changes</h2>
          <DataTable
            headers={["When", "Who", "What", "Target"]}
            rows={auditEntries.map((e) => [
              when(e.at),
              <code>{e.actorId.slice(0, 8)}</code>,
              e.action,
              `${e.targetType} ${e.targetId.slice(0, 8)}`,
            ])}
            emptyText="Nothing yet."
          />
          {guest ? null : (
            <p class="muted">
              <a href={`/orgs/${orgId}/audit`}>Open the audit log</a>
            </p>
          )}
        </section>
      )}
    </>
  );
}
