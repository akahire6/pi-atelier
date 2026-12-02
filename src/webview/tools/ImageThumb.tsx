// An image result fetched with `image.get` when the thumbnail mounts (the card is open). Clicking toggles between a
// thumbnail and the full width of the card. Size and dimensions are always shown.

import type { ImageRef } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useState } from "react";
import { useFormat, useImage } from "../platform";
import { Spinner } from "../ui";

export function ImageThumb({ image }: { image: ImageRef }) {
  const loaded = useImage(image.id);
  const format = useFormat();
  const [large, setLarge] = useState(false);
  const name = image.name ?? image.id;
  const dims = image.width && image.height ? `${image.width}×${image.height} · ` : "";
  const caption = `${name} · ${dims}${format.bytes(image.bytes)}`;
  return (
    <figure className="pia-image" data-large={large || undefined}>
      {loaded.status === "ready" ? (
        <button
          type="button"
          className="pia-image__button"
          aria-pressed={large}
          aria-label={large ? l10n.t("Show {0} as a thumbnail", name) : l10n.t("Show {0} at full width", name)}
          onClick={() => setLarge(!large)}
        >
          <img
            src={loaded.value.url}
            alt={name}
            {...(image.width ? { width: image.width } : {})}
            {...(image.height ? { height: image.height } : {})}
          />
        </button>
      ) : (
        <div
          className="pia-image__placeholder"
          style={image.width && image.height ? { aspectRatio: `${image.width} / ${image.height}` } : undefined}
          role={loaded.status === "error" ? "alert" : "status"}
        >
          {loaded.status === "error" ? (
            <span>{l10n.t("Could not load the image.")}</span>
          ) : (
            <Spinner label={l10n.t("Loading image")} />
          )}
        </div>
      )}
      <figcaption className="pia-muted">{caption}</figcaption>
    </figure>
  );
}
