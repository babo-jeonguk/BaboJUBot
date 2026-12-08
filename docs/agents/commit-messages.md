# Commit Messages

Format commit messages as `<type>(<scope>): <summary>` (omit `(<scope>)` when a change spans multiple areas without one clean scope).

- `type`: Conventional Commits type (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, etc.)
- `scope`: primary workspace folder (`core`, `web`, `server`, `runtime`, `process`, `db`, `contracts`) or single area (`ci`, `harness`)
- `summary`: English imperative mood, lowercase start, no trailing period

```text
feat(core): add organization isolation rules
docs: add agent routing docs
```
