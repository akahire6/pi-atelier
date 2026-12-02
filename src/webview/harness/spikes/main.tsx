// Entry of the spike pages: harness/spikes.html?spike=scroll|overlay|shiki (add &auto=1 to measure).
// Also built on its own with a CSP-wrapped HTML page to check the spikes like a real webview (see README).
import "../vscode-default.css";
import "./spikes.css";
import { createRoot } from "react-dom/client";
import { applyTheme } from "../themes";
import { OverlaySpike } from "./OverlaySpike";
import { ScrollSpike } from "./ScrollSpike";

const params = new URLSearchParams(location.search);
const spike = params.get("spike") ?? "scroll";
applyTheme("dark", document.documentElement, document.body);

function Nav() {
  return (
    <nav className="spk-nav">
      <a href="?spike=scroll">Scroll (2000 rows)</a>
      <a href="?spike=scroll&auto=1">Scroll: measure</a>
      <a href="?spike=overlay">Textarea overlay + IME</a>
      <a href="?spike=overlay&auto=1">Overlay: measure</a>
      <a href="?spike=shiki">Shiki (JS regex engine)</a>
      <a href="./index.html">Harness</a>
    </nav>
  );
}

function ShikiHost() {
  return (
    <div
      ref={(element) => {
        if (element && !element.dataset.started) {
          element.dataset.started = "1";
          void import("./shikiSpike").then(({ runShikiSpike }) => runShikiSpike(element));
        }
      }}
    />
  );
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <div className="spk">
      <Nav />
      <div className="spk-body">
        {spike === "overlay" ? <OverlaySpike /> : spike === "shiki" ? <ShikiHost /> : <ScrollSpike />}
      </div>
    </div>,
  );
}
