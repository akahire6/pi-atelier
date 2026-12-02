# Open the chat

On VS Code 1.106 or newer the chat opens in the **secondary side bar**, next to other chat views. On older
versions it is in the **Pi Atelier** view of the activity bar. You can also open any number of chats in editor
tabs. Change the default with `piAtelier.chat.preferredLocation`.

| Key                         | What it does                                       |
| --------------------------- | -------------------------------------------------- |
| Alt+P                       | Move focus to the chat input, and back again       |
| Alt+Shift+P                 | Open a chat in a new editor tab                    |
| Alt+L                       | Add the editor selection to the chat               |
| Enter / Shift+Enter         | Send / new line (see `piAtelier.chat.sendKey`)     |
| Enter while Pi is working   | Steer the current run; Alt+Enter queues a follow-up |
| Esc (input empty)           | Stop the agent                                     |

In the input:

- `@` mentions a file or folder (or the selection, problems or terminal output).
- `/` lists commands: Pi Atelier's own, plus Pi's prompt templates, skills and extension commands.
- `!` runs a shell command and shows its output to the model; `!!` runs it without adding it to the context.

The selection in the active editor is attached automatically, and the active file is offered as a suggestion
chip. Every chip shows how many tokens it will cost, and the message the model receives is shown exactly as sent.

The footer shows the mode, the model, the thinking level, the context meter and, for local models, tokens per
second and time to first token.
