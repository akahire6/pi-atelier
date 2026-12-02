# Sessions, the session tree and rewind

Every chat is an ordinary Pi session file in `~/.pi/agent/sessions`. Continue it later in the chat, or in a
terminal with `pi -c`.

**Sessions** (in the Pi Atelier view of the activity bar) lists the sessions of this workspace by date; sessions
of other folders are under **Show Sessions of Other Projects**. Open one in the chat or in a new tab, rename it,
or delete it (it goes to the trash).

**Session tree** shows the branches of the current session. Continue from any message, fork a new session from
it, label it, or filter the tree the way Pi's `/tree` does. A message with several branches shows a `‹2/3›`
pager in the chat.

## Rewind

Before Pi changes a file, Pi Atelier saves its previous content (in VS Code's storage, never in your
repository or in the session file). The **Rewind** button on each of your messages offers:

- **Restore code**: put the files back as they were before that message.
- **Rewind conversation**: continue from just before that message; your prompt returns to the input.
- **Restore code and conversation**: both.

Files changed by shell commands are not tracked, and the menu says so. A file that someone else changed in the
meantime is left alone and reported. Turn checkpoints off with `piAtelier.checkpoints.enabled`.
