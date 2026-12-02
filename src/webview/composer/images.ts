// Pasted and dropped images (design §9): PNG / JPEG / GIF / WebP up to 10 MB, sent as base64 with `attach.addImage`.

export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type ImageCheck = "ok" | "unsupported" | "tooLarge";

export function checkImage(file: { type: string; size: number }): ImageCheck {
  if (!(IMAGE_MIMES as readonly string[]).includes(file.type)) return "unsupported";
  if (file.size > MAX_IMAGE_BYTES) return "tooLarge";
  return "ok";
}

/** Image files in a clipboard or drop payload (`DataTransfer`). Other files are returned separately. */
export function filesOf(data: DataTransfer | null): { images: File[]; others: File[] } {
  const images: File[] = [];
  const others: File[] = [];
  if (!data) return { images, others };
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  } else if (data.files) {
    files.push(...Array.from(data.files));
  }
  for (const file of files) (file.type.startsWith("image/") ? images : others).push(file);
  return { images, others };
}

/** Base64 of a file's bytes, without the `data:` prefix. */
export function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      const comma = url.indexOf(",");
      resolve(comma === -1 ? "" : url.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}
