"use client";

import { MARK_PATH } from "@/components/Logo";

/** A receipt as a picture. No wallet address and no position number, either of which finds the wallet: people post these. */
export interface ReceiptImage {
  title: string;
  term: string;
  date: string;
  /** The same day for the file's name: "2026-11-23". */
  day: string;
  /** Four figures. The last one, the premium, is drawn in green. */
  rows: [string, string][];
}

/** The size X, Telegram and Discord show whole. */
const W = 1200;
const H = 675;
const EDGE = 64;

async function draw(r: ReceiptImage): Promise<HTMLCanvasElement | null> {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  if (!c) return null;
  // The page's own typefaces, which its shell names; the canvas does not inherit them.
  const faceOf = (el: string) => getComputedStyle(document.querySelector(el) ?? document.body).fontFamily;
  const face = faceOf(".earn-shell");
  const brand = faceOf(".earn-brand");
  await Promise.all([`700 40px ${brand}`, `500 30px ${face}`].map((f) => document.fonts.load(f))).catch(() => undefined);
  /** One line, made smaller until it fits `room`. */
  const text = (
    s: string,
    x: number,
    y: number,
    size: number,
    weight: number,
    color: string,
    room: number,
    align: CanvasTextAlign = "left",
    family = face,
  ) => {
    c.fillStyle = color;
    c.textAlign = align;
    let px = size;
    do c.font = `${weight} ${px}px ${family}`;
    while (c.measureText(s).width > room && --px > 14);
    c.fillText(s, x, y);
  };

  const sky = c.createLinearGradient(0, 0, W, H);
  sky.addColorStop(0, "#2450e6");
  sky.addColorStop(1, "#0d1f66");
  c.fillStyle = sky;
  c.fillRect(0, 0, W, H);
  // The site's engraved lines, large and faint.
  c.strokeStyle = "rgba(255,255,255,.1)";
  c.lineWidth = 1.5;
  for (let i = 0; i < 26; i++) {
    c.beginPath();
    c.moveTo(330, H + 10 + i * 9);
    c.bezierCurveTo(700, 560 - i * 9, 800, 60 + i * 13, 950, 90 + i * 9);
    c.bezierCurveTo(1060, 120 + i * 6, 1090, 330 - i * 10, 1260, 60 + i * 8);
    c.stroke();
  }

  // The logo, and the network it happened on.
  c.save();
  c.translate(EDGE, 48);
  c.scale(0.3, 0.3);
  c.translate(-48, -120);
  c.fillStyle = "#fff";
  c.fill(new Path2D(MARK_PATH));
  c.restore();
  text("Writ Fi", EDGE + 106, 95, 48, 700, "#fff", 300, "left", brand);
  const net = "GIWA Sepolia testnet";
  c.font = `650 25px ${face}`;
  const wide = c.measureText(net).width + 44;
  c.fillStyle = "rgba(255,255,255,.14)";
  c.beginPath();
  c.roundRect(W - EDGE - wide, 54, wide, 50, 25);
  c.fill();
  text(net, W - EDGE - wide / 2, 88, 25, 650, "#fff", wide, "center");

  text(r.title, EDGE, 246, 92, 750, "#fff", W - 2 * EDGE);
  text(r.term, EDGE, 304, 37, 560, "#cfdcff", W - 2 * EDGE);

  // The figures, two by two on a sheet.
  const top = 348;
  const tall = 222;
  c.fillStyle = "#fff";
  c.beginPath();
  c.roundRect(EDGE, top, W - 2 * EDGE, tall, 24);
  c.fill();
  c.strokeStyle = "#dfe6f5";
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(EDGE, top + tall / 2);
  c.lineTo(W - EDGE, top + tall / 2);
  c.moveTo(W / 2, top);
  c.lineTo(W / 2, top + tall);
  c.stroke();
  r.rows.forEach(([label, value], i) => {
    const x = (i % 2 ? W / 2 : EDGE) + 34;
    const y = top + (i > 1 ? tall / 2 : 0);
    const room = W / 2 - EDGE - 60;
    text(label, x, y + 42, 25, 550, "#5c6881", room);
    text(value, x, y + 87, 40, 720, i === 3 ? "#107357" : "#101933", room);
  });

  text("writ.fi", EDGE, 629, 36, 720, "#fff", 300);
  text(r.date, W - EDGE, 627, 26, 560, "#cfdcff", 600, "right");
  return canvas;
}

/** Offers the picture: the phone's share sheet where it takes files, a download elsewhere. False when neither works. */
export async function saveReceipt(r: ReceiptImage): Promise<boolean> {
  const canvas = await draw(r);
  const blob = canvas && (await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png")));
  if (!blob) return false;
  const name = `writ-earn-receipt-${r.day}.png`;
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
