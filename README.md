# Wyrd Company


## Renovate

This repository defines the independent Renovate preset for the wyrd-company owner.
Repositories under this owner can extend it with:

```json
{
  "extends": ["github>wyrd-company/.github:renovate-config"]
}
```

Renovate keeps supported managers enabled by auto-discovery. It opens separate major update pull requests, limits open and hourly pull requests, and does not merge updates automatically. When the base branch moves, it rebases its open pull requests, so each can be merged fast-forward after review. Lock files are maintained weekly. Renovate waits until an npm package version is one day old before it creates a branch or pull request for it, so that pnpm can install it. Lock file maintenance is not held.
