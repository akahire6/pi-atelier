// Entry of the development harness (`npm run dev:webview`). The order of the CSS imports mirrors VS Code:
// its default webview stylesheet comes first, the chat's own styles after it.
import "./vscode-default.css";
import "../ui";
import "./harness.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HarnessApp } from "./HarnessApp";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <HarnessApp />
    </StrictMode>,
  );
}
