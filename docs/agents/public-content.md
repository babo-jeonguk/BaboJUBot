# Public Content

Issues, pull requests, comments, commits, and code are read by people who have only the repository. Write them in English, and make them complete for that reader.

- Keep credentials, tokens, account data, and local absolute paths out of everything you publish, documents included.
- `$SCRATCH/` is a local workspace ignored by Git. Copy the relevant content instead of linking to files under it.

## Commits and branches

Follow [Conventional Commits](https://www.conventionalcommits.org/). Use `<type>(<scope>): <summary>` with a lowercase English imperative. Scope by workspace or area and omit the scope for cross-cutting changes.

- Keep one logical change per commit.
- Write the subject in the imperative mood, with no trailing period.
- Name the branch `<type>/<short-description>`, with the type of its main change.

## Posted Paths and Links

Reference only resources readers can open from the repository in any GitHub issue or PR title, body, or comment. Summarize evidence inline or link committed files using full GitHub blob URLs (`https://github.com/<owner>/<repo>/blob/<branch-or-full-SHA>/<path>`), since relative links do not resolve on GitHub issue/PR pages.

- Route every `gh issue` / `gh pr` command that writes a title, body, comment, review, or merge message through `node scripts/gh-post.mjs` with the same arguments. The wrapper validates the content before calling `gh` and exits 1 without posting on violations.
- Avoid referencing Git-ignored folders by path; refer to product runtime locations by config variable (such as `BABOJUBOT_HOME`) and artifact output destinations by generic phrases (such as "a temporary folder outside the repository"). Bare filenames like `auth.json` are fine. Follow this rule even for phrasings the checker cannot catch automatically.
- Write all links in standard Markdown (raw HTML `href` is rejected), using clean repo-relative paths and GitHub blob refs pointing to an `origin` branch or a full 40-character SHA pushed to `origin` (local branches, tags, short SHAs, and `origin/...` refs are rejected).
- Local paths passed to `--body-file` are never posted; only their contents are checked.
