# Echo Source Control

The `echo-git` mod combines Git Graph history and repository
actions with the Better Changes working tree and diff renderer. The inspector
uses a shared header, collapsible file groups, and a saved Graph divider. The
existing graph-only pane is available through the `graph` role. The regular
inspector and the graph-only pane retain their commit context menus.
See [changes/README.md](changes/README.md) for the preview and staging modules.

- The Graph scope filters to All Branches, Current, or Remotes. Expanding a
  commit shows its subject, author, refs and changed files inline. Checkout is available from the ref and commit context menus. Graph and Changes open the same
  reusable diff preview for their space.
- Context menus, repository dialogs, Graph Settings, and the upstream update
  window are separate roles of the same mod. Automatic update checks stay
  disabled for this customized build.
- Branch writes and network operations run from user actions. Sync asks for
  confirmation, fetches, and only pushes to the configured upstream or
  fast-forwards the working branch.
- See NOTICE and the included licenses for the Git Graph and Better Changes
  origins.
