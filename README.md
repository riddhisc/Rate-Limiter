# Gatekeeper

A small, self-hostable API protection and usage-control platform: rate limiting, quotas, and abuse prevention for multiple applications via SDKs, with a dashboard to configure and observe it.

Status: **Phase 0 (scaffold)**. See [docs/PROPOSAL.md](docs/PROPOSAL.md) for the architecture and roadmap, and [docs/adr](docs/adr) for decisions.

## Quick start

```bash
nvm use            # Node 22
corepack enable    # pnpm 9
pnpm install
docker compose -f infra/docker-compose.yml up -d
pnpm verify
```
