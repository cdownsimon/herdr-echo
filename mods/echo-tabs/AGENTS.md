# Echo Tabs

The tab strip and close dialog belong to the `echo` layout. The prior Liquid Glass tab strip is its source. Working indicators use the shared native SVG spinner with `.spin(900)`. Reduce Motion keeps the same glyph still.

The pane close button, context menu, command palette and Cmd+Shift+W route through `request-close-pane`. The tab strip verifies the pane ID and live split count before closing a single split or delegating the last pane to `requestClose`.

The close glyph and the layout's Cmd+W share `requestClose`: a tab that is
provably disposable — exactly one live non-terminal pane with a matching
reported count — closes at once with a plain `tab.close` and no prompt.
Two proofs count, all re-read at activation: a file preview needs exactly
one `.viewers` record marking `preview: true` for the same space on a
Files mod (`better-files`/`echo-files`); a file diff
opened from Changes needs the space's own `<mod>.diff-tabs` selection
with a nonempty path, exactly one pane of that Changes clone
(`better-changes`/`echo-git`) inside the space, and
either the pane's published `pane-heads` diff head (numeric `add`/`del`)
or a fresh open still inside its 1500 ms pending window named after the
picked file. Ambiguous or unproven tabs — splits, reported extra panes,
stale pending records, wrong or missing registries — still ask through a
close
confirmation drawn by this mod itself: an overlay copy of
`echo-tabs` (the `mod.json` `overlay` defaults), which
`Tabs.init` routes to `CloseTabPrompt` in `close-tab.js`. The × passes
`role: "confirm-close"` with the exact `spaceId`/`tabId`; a bare overlay
(Cmd+W) targets the active tab of the active space. The key reaches the
strip as the `request-close` mod command — `layout:echo` binds
`cmd-w` to `echo-tabs.request-close` — which only the
normal strip copy consumes via `nextCommand()`; overlay copies never
listen, and the loop re-checks the shown layout and any drag capture
before acting. The prompt freezes the target and its `tabPresentation` name at init, so focus changes cannot redirect the close. Before issuing a close, it checks that the exact target is still live.

Close Tab and Close Space always stack the full-width destructive action 8 px above Cancel, in the same Tab order. Keep 14 px button corners inside the 26 px card with a 12 px inset. Use `dangerFill` with white semibold `dangerForeground` text and a matching focus ring. Reserve `danger` for red text. Only enabled buttons get a pointer cursor and a Tab stop.

The root owns initial focus. Plain Return confirms only if another tab will remain and no pane on the target tab is `working` or `blocked`. Recheck both conditions at keypress. Active agents, last tabs and whole spaces require a click or keyboard activation of the focused button. Show the applicable 11 px keyboard hint while the target is live. Escape and ⌘. cancel.


## Agent session titles

As in stock `tabs`, a tab Herdr named — `named: false`, a legacy `tbN`
ordinal, or a name equal to its program — shows its agent's live session
title via `tabPresentation` in `main.js`, driven by the focused agent pane
in that tab (first agent otherwise). Status glyphs are stripped and titles
that are a path, a `user@host` prompt, the raw terminal id or the program
name fall back to the program name; a name the person gave stays and no
persistent rename is made. File tabs always keep the filename. The
drag-capture snapshot shares the same presentation, frozen at press time.

## Preview tab styling

A preview tab and its drag ghost use secondary text in the layout font's italic face. Each preview record must belong to a live pane of the same Files mod, from `better-files.viewers` or `echo-files.viewers`. Keeping the preview restores primary upright text. The effect follows the tab ID after a rename.

## Tab reorder feedback

A left double-click on the unused tab strip opens a normal terminal tab.
Consume the second press before the layout's window-drag handler can
maximize the window. A single press on the empty strip still allows
window dragging, and a double-click on a tab still renames it.

Dragging uses a 6 px threshold, a floating preview, a faint placeholder and an
accent insertion marker. Neighbor capsules use native `left` springs with a 220 ms response.
The scroll row stays in core order during the preview; original measured
midpoints determine the destination so animated hitboxes cannot cause oscillation.
Convert event coordinates and measured widths from native pixels using the zoom.

Keep widths fixed during a press and validate the space and ordered tab IDs before
committing. Only a valid drop sends `tab.move`, once, with a one-based destination.
An unframed window overlay (`role: "tab-drag-capture"`) receives the press from
mouse-down, before the threshold, so immediate movement out of the strip is covered.
Valid tab presses bubble to the viewport to obtain its bounds; rejected presses
must still stop propagation so they cannot drag the app window.

Leaving the tab strip keeps dragging. The preview remains vertically centered
inside the original viewport and clamps horizontally to its edges. A clipped
visual container preserves the tab's natural width even in a narrower viewport;
the full-window root continues receiving events outside that container.
Normalize the captured viewport by zoom before positioning it in the overlay.
Tab bodies, close glyphs and drag previews use the normal arrow cursor.
Release anywhere inside the Herdr window commits the displayed horizontal
destination. Escape, whole-window exit,
deactivation, wheel input or a changed tab list cancels. The overlay owns keyboard
focus for the press and returns it afterwards; ordinary clicks still select.
Dropping over a close glyph must never close the tab. Preserve the click suppression
and the distinction between left/right handlers in the regression test stub.

Each overlay is a separate mod copy. Native probing found that `sessionStorage`
does not carry values between copies. The bounded shared key
`echo-tabs.drag` carries token, sequence, phase and destination
changes. Pointer coordinates stay local to the overlay. During capture the
owner reads the key reactively, applies tracking during render and defers
completion to a zero-delay callback that revalidates the press. A 250 ms
watchdog checks for missed updates, lost ownership and window deactivation.
Cleanup cancels both timers, closes the exact owned overlay and clears the
shared record only if its token still matches. Never sweep guessed overlay IDs.

Before replacing a press, settle any recorded drop through the same validation
path. A move reporting a released left button cancels capture. The source's
fast mouse-up fallback must honor Escape. A confirmed captured click
also needs to select its source when the underlay release has no capsule id.
Capture lifecycle tests instantiate both real views against the same shared stub.

A pending preview lasts until core reports the new order or 1200 ms elapses.
Snap the position on that order change to avoid applying an old
offset to a newly arranged row. There is no automatic edge scrolling during drag.

Verification includes state transitions in `tests/preview-tabs.test.mjs` and a
native render fixture. Physical pointer gestures were not automated; do not
describe the fixture as a mouse interaction test.

## Verify

```sh
node --experimental-default-type=module --experimental-vm-modules --test \
  tests/preview-tabs.test.mjs
herdr-app check .
```

Run these commands from this mod's directory. Also inspect the live layout,
because the native check does not exercise every deferred row or interaction.
