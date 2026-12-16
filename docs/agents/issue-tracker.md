# GitHub issue tracker

Before opening an issue or posting a comment, route suspected vulnerabilities and leaked credentials through the [private reporting policy](../../SECURITY.md). Authorization to post an ordinary ticket does not authorize disclosure.

WearBase specifications and tickets live in [byx-darwin/wearbase Issues](https://github.com/byx-darwin/wearbase/issues). Run `rgf` from the WearBase checkout and verify `origin` points at that repository before writing to the tracker.

- Find related work with `rgf issue list --state open` and read a candidate with `rgf issue view <number>` and `rgf issue comments <number>`.
- Publish approved work with `rgf issue create` and add updates with `rgf issue comment`. During the RGF clarification phase, keep `/to-spec` output in the local file named by the workflow. Reuse a verified matching open parent. If a new parent is needed, the orchestrator publishes it only with explicit approval. Review drafts, publishing comments, ticket creation, labeling and closing issues have distinct scopes. Reuse prior approval for the same content and targets.
- Match [historical releases](../index.md#已交付版本) by repository, exact version, parent and objective before resuming RGF. Read `current_phase` and the individual phase evidence. An active file can outlive delivery. Preserve stale records without restarting completed work, rewriting evidence or blocking a distinct new task. A reopened issue needs an explicit new scope.
- In batch runs, stay within the approved tickets. Inspect all blockers, including those outside the selection. Keep drafts local until publication is authorized. Confirm returned references before recording evidence.
- Link child tickets and blockers using native GitHub relationships when the installed `rgf` supports them. Otherwise include `Part of #<parent>` and `Blocked by: #<issue>` lines in the ticket body. A ticket can start when its blockers are closed.
- Use the [triage label mapping](triage-labels.md) when assigning a triage state.

**PRs as a request surface: no.** Use GitHub Issues for feature requests and triage.
