# Web search and MCP servers

## Web search

Pi has no web tools of its own. Pi Atelier adds two small ones, `web_search` and `web_fetch`, sized to the
model's context window.

1. Choose a provider in `piAtelier.web.provider`: **Brave** (default), **Tavily**, **Exa** or a self-hosted
   **SearXNG** (no key; set `piAtelier.web.searxngUrl`).
2. Run **Pi Atelier: Set Web Search API Key…**. The key is kept in VS Code's secret storage and is hidden from
   the agent's shell commands.
3. Run **Pi Atelier: Test Web Search**.

Fetched pages are marked as untrusted content. `web_fetch` refuses local and private addresses unless you allow
them (`piAtelier.web.allowLocalFetch`), and in Ask, Auto-edit and Plan it asks before opening a URL that the model
made up rather than one that came from you or a search result.

## MCP servers

Pi has MCP support built in; Pi Atelier manages its configuration. The **MCP** tab of the settings shows each
server's state and tools, and what the directly declared tools cost per request. From there you can enable,
disable or remove servers, sign in to servers that use OAuth, and choose how their tools are exposed to the
model (small local models do best with a few direct tools). **Add Brave Search** installs the Brave Search MCP
server in one step.

**Import MCP Servers from Other Apps…** reads the configuration of Claude Code, Claude Desktop, Cursor, VS Code,
GitHub Copilot CLI and Cline, converts it for Pi and shows the result as a diff of `~/.pi/agent/mcp.json`.
Nothing is written until you save.
