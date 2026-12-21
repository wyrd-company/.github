# Wyrd Company

## Renovate

This repository defines the independent Renovate preset for the wyrd-company owner.
Repositories under this owner can extend it with:

```json
{
  "extends": ["github>wyrd-company/.github:renovate-config"]
}
```

Renovate discovers supported dependency files automatically. It opens up to three ordinary update PRs at a time and up to two per hour. Eligible major upgrades get first claim on the next available slot and keep their own PRs. If the queue is full, a slot has to clear before Renovate can open another ordinary update. Renovate rebases open PRs when the base branch moves and leaves merging to reviewers.

The preset waits three days after publication for releases across datasources that report a timestamp. npm updates require a timestamp. When another datasource omits the timestamp, the update can proceed. Weekly lockfile maintenance runs on its own schedule. Set `minimumReleaseAge: 4320` in `pnpm-workspace.yaml` to apply the same policy to direct installs. Renovate's vulnerability-alert PRs bypass its cooldown. For an emergency fix that Renovate cannot propose, scope any package-manager exception to the affected dependency and cite the advisory in the PR.

Renovate proposes full commit SHA pins for GitHub Actions and reusable workflows, and digest pins for supported container images, including devcontainer base images. Existing groups for related dependencies keep their own rules. On Mondays (UTC by default), Renovate can open a group for otherwise ungrouped minor and patch updates to JavaScript linters and type definitions, plus a patch group per datasource for the remaining ungrouped patches.
