# Choose an approval mode

The mode decides what Pi may do without asking. Pick it from the pill at the bottom left of the chat, with
Shift+Tab in the chat, or with **Pi Atelier: Set Approval Mode…**. New chats start in
`piAtelier.approval.defaultMode`.

| Mode                 | Reads in the workspace | Edits in the workspace | Shell commands, other tools |
| -------------------- | ---------------------- | ---------------------- | --------------------------- |
| **Ask** (default)    | run                    | ask, with a diff       | ask                         |
| **Auto-edit**        | run                    | run                    | ask                         |
| **Auto (Pi native)** | run                    | run                    | run                         |
| **Plan**             | run                    | refused                | read-only commands only     |

Auto is how Pi behaves in its terminal. Plan asks Pi to explore and propose a plan; when the plan is ready you
can run it in Ask or Auto-edit, ask for changes, or keep planning.

When Pi wants to edit a file, the **approval dock** above the input shows the exact diff Pi's edit tool would
apply:

- `1` or Enter: allow once. `2`: allow and add a session rule (its text is shown, for example `edit: src/**`).
- `3` or Esc: deny. Tab: write a reason, which Pi receives with the denial. Shift+3: deny and stop the run.
- `D`: review in VS Code's diff editor. There you can revert hunks or type your own changes before you accept
  (Ctrl+Enter / Cmd+Enter) or reject (Ctrl+Shift+Backspace / Cmd+Shift+Backspace). Pi is told what you changed.

Rules for shell commands match by prefix and are a convenience, not a security boundary. In an untrusted
workspace only Ask and Plan are available.
