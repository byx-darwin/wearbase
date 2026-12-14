# GitHub issue tracker

Before opening an issue or posting a comment, route suspected vulnerabilities and leaked credentials through the [private reporting policy](../../SECURITY.md). Authorization to post an ordinary ticket does not authorize disclosure.

WearBase specifications and tickets live in [byx-darwin/wearbase Issues](https://github.com/byx-darwin/wearbase/issues). Run `rgf` from the WearBase checkout and verify `origin` points at that repository before writing to the tracker.

- Find related work with `rgf issue list --state open` and read a candidate with `rgf issue view <number>` and `rgf issue comments <number>`.
- Publish approved work with `rgf issue create` and add updates with `rgf issue comment`. During the RGF clarification phase, keep `/to-spec` output in the local file named by the workflow. The workflow publishes the parent issue after clarification.
- Link child tickets and blockers using native GitHub relationships when the installed `rgf` supports them. Otherwise include `Part of #<parent>` and `Blocked by: #<issue>` lines in the ticket body. A ticket can start when its blockers are closed.
- Use the [triage label mapping](triage-labels.md) when assigning a triage state.

**PRs as a request surface: no.** Use GitHub Issues for feature requests and triage.
