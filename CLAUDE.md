# Project rules

## Documentation

- All documentation (design docs, specs, notes) lives in `docs/` inside this workspace, e.g. `docs/robotcraft-design.md`.
- Never write documentation to `/tmp` or other temp/plan directories. If a harness forces a plan or doc into a temp location (plan mode does this), copy the finished document into `docs/` so the workspace copy is the source of truth.
