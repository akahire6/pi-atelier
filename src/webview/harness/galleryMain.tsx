// Entry of the state gallery page (harness/gallery.html).
import "./vscode-default.css";
import "../ui";
import "./harness.css";
import { createRoot } from "react-dom/client";
import { GalleryApp } from "./GalleryApp";

const container = document.getElementById("root");
if (container) createRoot(container).render(<GalleryApp />);
