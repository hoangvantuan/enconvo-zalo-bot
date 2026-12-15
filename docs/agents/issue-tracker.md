# Issue tracker: GitHub

Track issues and specs in `hoangvantuan/enconvo-zalo-bot`. Use `gh` from this clone. Before the first write, verify `gh repo view --json nameWithOwner`; stop if the target differs.

**PRs as a request surface: no.**

- Publish: `gh issue create --title "..." --body "..."`.
- Fetch: `gh issue view <n> --json number,title,body,labels,comments`.
- List: `gh issue list --state open`; filter with `--label`.
- Label: `gh issue edit <n> --add-label <label>` or `--remove-label <label>`.
- Explain with `gh issue comment <n> --body "..."` before `gh issue close <n>`.
- Prefer native sub-issues and dependencies. If unavailable, put `Part of #<parent>` and `Blocked by: #<n>` at the top of the child body. Start only after all blockers close.
- For `/wayfinder`, use one `wayfinder:map` issue and linked `wayfinder:<type>` children. Claim the first open, unassigned, unblocked child in map order with `gh issue edit <n> --add-assignee @me`. Record the resolution on the map.
