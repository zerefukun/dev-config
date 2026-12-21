# dev-config

A change here reaches a repo only when that repo's pin moves.

- A change to a composite action ships as two tagged commits, because a commit cannot name its own SHA: (1) the commit that changes the actions, `version` bumped and tagged; (2) the commit that repoints `check.yml` at (1), `version` bumped again and tagged. Consumers pin the actions at (1) and the workflow calls at (2), and each tag sits on exactly the commit its pins name.
- After tagging, bump `zerefukun/project-template`'s pins: `setup/ci.single.yml` and `setup/ci.monorepo.yml` to (2), `.github/workflows/template.yml` and `DEV_CONFIG` in `setup/dependencies.ts` to (1).
- This repo's own suite needs Docker on its runner: the dev-server suites start Postgres containers, the only containers in CI, while `lint-workflows` refuses one in every workflow (README, "Gating this repo").
