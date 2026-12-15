# Source Control changes and diffs

Working-tree and diff modules adapted from Better Changes 2.5.0. The parent
Source Control mod provides the inspector, repository actions, and Graph.
See the package recipe and NOTICE for attribution and installation.

- Working-tree stages and diff previews share the `echo-git`
  namespace. The preview registry identifies the exact tab and pane.
- Changes renders the commit input, Staged Changes, and Changes groups.
  File rows offer stage, unstage, and confirmed discard. Groups with more
  than 35 visible rows page in the group header without changing counts or action scope.
- Graph uses the changed-file reader to expand a commit inline. Graph and
  working-tree selections reuse the same file diff pane and its Inline or Side
  by Side preference. The pane retains Full File and the line counts.
- Folder changes hide stale data while the new repository loads. The diff
  renderer keeps its opaque surface, syntax colors and native scroll behavior.
