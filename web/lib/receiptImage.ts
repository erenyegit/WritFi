"use client";

/** A receipt as a picture. No wallet address on it: people post these. */
export interface ReceiptImage {
  id: string;
  title: string;
  rows: [string, string][];
  foot: string;
}

const W = 1200;
const H = 675;
const EDGE = 60;

function draw(r: ReceiptImage): HTMLCanvasElement | null {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  if (!c) return null;
  // The page's own typeface, which its shell names; the canvas does not inherit it.
  const face = getComputedStyle(document.querySelector(".earn-shell") ?? document.body).fontFamily;
  const text = (s: string, x: number, y: number, size: number, weight: number, color: string, align: CanvasTextAlign = "left") => {
    c.fillStyle = color;
    c.textAlign = align;
    let px = size;
    do c.font = `${weight} ${px}px ${face}`;
    while (c.measureText(s).width > W - 2 * EDGE - (align === "right" ? 340 : 0) && --px > 14);
    c.fillText(s, x, y);
  };
  c.fillStyle = "#f4f7ff";
  c.fillRect(0, 0, W, H);
  c.fillStyle = "#2147d4";
  c.fillRect(0, 0, W, 10);
  text("Writ Earn", EDGE, 88, 38, 700, "#2147d4");
  text(`#${r.id}`, W - EDGE, 88, 26, 600, "#5c6881", "right");
  text(r.title, EDGE, 196, 66, 700, "#101933");
  r.rows.forEach(([label, value], i) => {
    const y = 245 + 78 * i;
    c.strokeStyle = "#ccd6ef";
    c.beginPath();
    c.moveTo(EDGE, y);
    c.lineTo(W - EDGE, y);
    c.stroke();
    text(label, EDGE, y + 49, 27, 500, "#5c6881");
    text(value, W - EDGE, y + 49, 29, 650, "#101933", "right");
  });
  text(r.foot, EDGE, 620, 23, 500, "#5c6881");
  return canvas;
}

/** Offers the picture: the phone's share sheet where it takes files, a download elsewhere. False when neither works. */
export async function saveReceipt(r: ReceiptImage): Promise<boolean> {
  const canvas = draw(r);
  const blob = canvas && (await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png")));
  if (!blob) return false;
  const name = `writ-earn-receipt-${r.id}.png`;
  if (window.matchMedia("(pointer: coarse)").matches && navigator.canShare) {
    const files = [new File([blob], name, { type: "image/png" })];
    if (navigator.canShare({ files })) {
      try {
        await navigator.share({ files });
        return true;
      } catch (e) {
        // Closing the share sheet is a choice, not a failure.
        if ((e as Error).name === "AbortError") return true;
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  return true;
}
