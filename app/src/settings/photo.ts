// Turn a picture the person picks into a small square avatar: centre crop (a little above the middle on tall
// pictures, where faces usually are), 256 x 256 px, JPEG. Runs on the device; the picture is never uploaded.

export const PHOTO_SIZE = 256;
export const PHOTO_FILE_MAX_BYTES = 20 * 1024 * 1024;

export class PhotoError extends Error {
  constructor(
    public code: "not_a_picture" | "too_large" | "unreadable",
    message: string,
  ) {
    super(message);
  }
}

/** Square crop of a w x h picture: [x, y, side]. */
export function squareCrop(w: number, h: number): [number, number, number] {
  const side = Math.min(w, h);
  const x = Math.round((w - side) / 2);
  const y = Math.round((h - side) * (h > w ? 0.2 : 0.5));
  return [x, y, side];
}

export async function photoToAvatar(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new PhotoError("not_a_picture", "That file is not a picture.");
  if (file.size > PHOTO_FILE_MAX_BYTES)
    throw new PhotoError("too_large", "That picture is over 20 MB. Pick a smaller one.");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new PhotoError("unreadable", "That picture could not be opened."));
      i.src = url;
    });
    const [x, y, side] = squareCrop(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = PHOTO_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new PhotoError("unreadable", "That picture could not be opened.");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, x, y, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
    return canvas.toDataURL("image/jpeg", 0.86);
  } finally {
    URL.revokeObjectURL(url);
  }
}
