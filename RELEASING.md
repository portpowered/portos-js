# Releasing @portpowered/portos

Releases publish to npm from GitHub Actions with npm trusted publishing (OIDC): there is no npm token anywhere, and
every version carries a provenance attestation.

## How a release happens

1. Contract updates arrive as pull requests from the daily **Contract update** workflow
   (`.github/workflows/contract-update.yml`). It reads `next` on `@portpowered/reference-data`; when that is newer
   than `contract.json`'s `referenceData`, it runs `scripts/generate.sh update`, then `npm ci`, `npm test` and
   `npm run build`, pushes `contract/reference-data-<version>` and opens a pull request whose title starts with
   `feat!:`, `feat:` or `fix:` (from `portos-sdkgen diff`). Run it by hand from the Actions tab with any dist-tag or
   exact version.
   - A pull request opened with `GITHUB_TOKEN` does not start CI; the workflow already ran the same checks.
     Push an empty commit to the branch (or close and reopen) if you want CI on it.
   - If the repository does not let GitHub Actions create pull requests, the workflow opens an issue linking the
     branch instead. To allow pull requests: Settings > Actions > General > Workflow permissions >
     "Allow GitHub Actions to create and approve pull requests".
2. Pick the version from the commits since the last tag (while at 0.x: `feat!:` and `feat:` bump the minor, `fix:` the
   patch). In one pull request set `version` in `package.json` and `SDK_VERSION` in `src/runtime/version.ts` (a unit
   test keeps them equal), then merge it.
3. Tag `main` and push the tag:

   ```sh
   git tag v0.1.0 && git push origin v0.1.0
   ```

4. **Release** (`.github/workflows/release.yml`) runs CI on the tag, checks the tag equals `v` + `package.json`'s
   version, runs `npm publish --provenance --access public` (dist-tag `latest`; `next` for a pre-release such as
   `v0.2.0-rc.1`; `prepack` cleans and rebuilds `dist/`), and creates the GitHub release.

Rollback is fix-forward: publish a patch, then `npm deprecate @portpowered/portos@<bad version> "<reason>"`.

## One-time setup: npm trusted publisher

The package must exist on npm before a trusted publisher can be added (the first version may be published by hand
with `npm publish --access public` from a clean `npm ci && npm run build`). Then on npmjs.com, package
`@portpowered/portos` > Settings > Trusted Publisher > GitHub Actions:

| Field | Value |
| --- | --- |
| Organization or user | `portpowered` |
| Repository | `portos-js` |
| Workflow filename | `release.yml` |
| Environment name | (leave empty) |

Then, under Publishing access, choose "Require two-factor authentication and disallow tokens" so only the workflow
can publish. The workflow needs npm 11.5.1 or later (it installs it) and `id-token: write` (set on the publish job).

## Generator and contract pins

`contract.json` pins both inputs of `src/generated/`:

- `referenceData`: the `@portpowered/reference-data` version. The contract-update workflow moves it.
- `sdkgen`: the `portos-sdkgen` commit (or tag) to run. Move it by hand in a pull request, run
  `npm run generate`, and commit the result; CI fails if `src/generated/` differs from what the pins produce.
