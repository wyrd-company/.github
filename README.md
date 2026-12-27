# Wyrd Company

## Renovate

This repository defines the independent Renovate preset for the wyrd-company owner.
Repositories under this owner can extend it with:

```json
{
  "extends": ["github>wyrd-company/.github:renovate-config"]
}
```

Renovate discovers supported dependency files automatically. Per repository, it opens up to three update PRs at a time and up to two per hour. Vulnerability-alert PRs have a separate allowance. Eligible major upgrades get first claim on the next available slot for other updates and keep their own PRs. Renovate rebases open PRs when the base branch moves and leaves merging to reviewers.

The preset waits three days after publication for releases across datasources that report a timestamp. npm updates require a timestamp, as do all Gelato dependency releases under its existing policy. Other repositories can require timestamps for selected datasources with `minimumReleaseAgeBehaviour: "timestamp-required"` in a package rule. Otherwise, updates without timestamps can proceed. Renovate's vulnerability-alert PRs bypass its cooldown. For an emergency fix that Renovate cannot propose, scope any package-manager exception to the affected dependency and cite the advisory in the PR.

Releases of what we maintain do not wait. The preset matches them by the name they are published under: the `@wyrd-company` npm scope, `ghcr.io` images and GitHub repositories of `wyrd-company`, `boblangley` and `TheLangleys`, our crates by exact name, and [mnemonic](https://github.com/danielmarbach/mnemonic) (`@danielmarbach/mnemonic-mcp`), where one of us is a maintainer. Add a new crate to the list once we own it on crates.io. A repository rule that sets `minimumReleaseAge` for one of these overrides the preset, so do not repeat the three-day hold there. Keep the one-day age that the release-chain template sets on the Intentional CLI pin: it gives a new tag time to have its release published. In a `pnpm-workspace.yaml` that sets `minimumReleaseAge`, add `"@wyrd-company/*"` and `"@danielmarbach/mnemonic-mcp"` to `minimumReleaseAgeExclude`.

Weekly lockfile maintenance runs on its own schedule. Renovate passes the age limit to npm and Poetry during lockfile refreshes. For pnpm, set `minimumReleaseAge: 4320` in `pnpm-workspace.yaml` for dependency resolution and lockfile refreshes. For uv, set `exclude-newer = "3 days"` under `[tool.uv]` in `pyproject.toml` to check the upload date of each wheel or source archive. Other package managers need their own install-time cooldown support.

Renovate proposes full commit SHA pins for GitHub Actions and reusable workflows, and digest pins for supported container images, including devcontainer base images. On Mondays (UTC by default), Renovate can open a group for otherwise ungrouped minor and patch updates to JavaScript linters and type definitions, plus a group per datasource for remaining ungrouped patches and digest updates. Built-in groups for related dependencies keep their rules. If a repository regroups updates covered by the Monday rules, set an explicit `schedule` on the repository's group so the schedule stays consistent as its members change.

## Wyrd Release Sidecar Template (`templates/wyrd-release/`)

This repository ships the modular `wyrd-release` Toha template (`gh:wyrd-company/.github#templates/wyrd-release`) that composes with `wyrd-company/intentional-release`'s public `release-chain` template without overlapping rendered files. Its selectable parts are:

- `terraform`: Renders `.github/workflows/terraform.yml`, reusable `.github/workflows/terraform-plan-exec.yml`, per-environment reusable `.github/workflows/terraform-apply-<env>.yml`, optional `.github/workflows/terraform-apply.yml`, and optional `infra/backend.tf` with Azure OIDC state isolation and `release-chain` stall-gate wiring. Public and Enterprise Cloud repositories use `github-environment` production approval today; `service`-backed production approval (including private GitHub Free Mode B) is gated behind an explicit preview opt-in until `wyrd-company/intentional-release#250` ships `/v1/terraform-approvals*`.
- `homebrew`: Renders `.github/actions/wyrd-homebrew-formula/` for `wyrd-company/homebrew-tools` formula generation (`github-release` or `npm` sources).
- `repo-wyrd-foo`: Renders `.github/actions/wyrd-submit-linux-packages/` wrapping `wyrd-company/repo.wyrd.foo`'s pinned submission action.
- `docs-hooks`: Renders `.github/workflows/publish-wyrd-foo.yml` and optional `.github/workflows/publish-site.yml` conforming to `release-chain`'s `workflow_call` hook contract.

Companion `templates/wyrd-release/release-chain-defaults.yml` supplies Wyrd's standard `release-chain` preset answers, and `scripts/bootstrap-terraform-repo.sh` idempotently provisions Wyrd's shared versioned Azure state Storage Account, per-environment seeded v4 state containers, live `sub_claim_prefix`-scoped Entra Flexible Federated Identity Credentials, dedicated read-only plan and per-environment write Key Vaults, and Mode A/B GitHub variables (enforcing the Mode A two-pass `can_admins_bypass: false` read-back gate before creating Entra credentials).

Run `node --test tests/wyrd-release.test.mjs` to render and validate all template combinations, `actionlint` / `shellcheck` checks, Homebrew formula generation, and mocked bootstrap flows.
