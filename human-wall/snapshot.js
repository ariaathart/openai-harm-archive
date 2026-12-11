function imageBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("The browser couldn’t render the image."));
  }, type, quality));
}

export async function capturePage(page, fillWall) {
  const copy = page.cloneNode(true);
  for (const control of copy.querySelectorAll("[data-snapshot-exclude], .add-slot a, .archive-bar, .wall-footer")) control.remove();
  for (const link of copy.querySelectorAll("a")) link.removeAttribute("href");
  fillWall(copy.querySelector("#entries"));

  const frame = document.createElement("div");
  const width = Math.min(document.documentElement.clientWidth, Math.ceil(page.getBoundingClientRect().width) + 20);
  frame.inert = true;
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = `position:fixed;left:-20000px;top:0;display:flow-root;width:${width}px;background:#111317`;
  frame.append(copy);
  document.body.append(frame);

  try {
    await document.fonts?.ready;
    const height = Math.ceil(frame.getBoundingClientRect().height);
    const pixelRatio = Math.min(2, 1600 / width, 9000 / height, Math.sqrt(12_000_000 / (width * height)));

    if (pixelRatio < .8 || !globalThis.htmlToImage) return { markup: copy.outerHTML };

    try {
      const canvas = await globalThis.htmlToImage.toCanvas(frame, {
        width,
        height,
        pixelRatio,
        skipFonts: true,
        backgroundColor: "#111317",
        style: { position: "static", left: "auto", top: "auto" }
      });
      return { canvas, markup: copy.outerHTML };
    } catch {
      return { markup: copy.outerHTML };
    }
  } finally {
    frame.remove();
  }
}

async function htmlSnapshot(markup) {
  const response = await fetch(new URL("./styles.css", import.meta.url));
  if (!response.ok) throw new Error("The snapshot styles couldn’t load.");
  const styles = await response.text();

  return new Blob([`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GPT-4o Deprecation Schedule</title><style>${styles}</style></head><body>${markup}</body></html>`], { type: "text/html" });
}

export async function downloadSnapshot({ canvas, markup }) {
  const png = canvas ? await imageBlob(canvas, "image/png").catch(() => null) : null;
  const blob = png ?? await htmlSnapshot(markup);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `human-wall-snapshot.${png ? "png" : "html"}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return png ? "PNG" : "HTML";
}