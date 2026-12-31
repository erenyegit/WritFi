"use client";

import { MARK_PATH } from "@/components/Logo";

import { tradesAt, versusHolding, type Terms } from "./earnScenario";
import { fmtBtc8, fmtUsd } from "./format";
import { payoffAt, payoffPlot } from "./payoff";

/**
 * A result as a picture, drawn from the position's own figures. A simulation
 * says so in large letters, keeps its lines dashed and its wording conditional.
 * No wallet address and no position number, either of which finds the wallet:
 * people post these.
 */
export interface EarnPicture {
  simulated: boolean;
  terms: Terms;
  /** BTC at expiry, USD. */
  price: number;
  /** Unix seconds. */
  expiry: number;
  /** The figures as the page writes them. */
  locked: string;
  received: string;
  premium: string;
  difference: string;
}

const W = 1600;
const H = 900;
const BLUE = "#193bc6";
const LIME = "#e2ff87";
const CORAL = "#ff9a89";
const WHITE = "#fff";
const GHOST = "#d4dfff";
const INK = "#111932";
const MUTED = "#536078";
const RULE = "#cbd2de";

const usd = (v: number) => fmtUsd(v, Number.isInteger(v) ? 0 : 2);

async function draw(r: EarnPicture): Promise<HTMLCanvasElement | null> {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  if (!c) return null;
  const root = getComputedStyle(document.documentElement);
  const family = (name: string) => root.getPropertyValue(`--font-desk-${name}`).trim() || "sans-serif";
  const display = family("display");
  const plain = family("text");
  const mono = family("mono");
  await Promise.all([`600 48px ${display}`, `500 32px ${plain}`, `500 20px ${mono}`].map((f) => document.fonts.load(f))).catch(
    () => undefined,
  );

  /** One line, made smaller until it fits `room`; returns its width. */
  const text = (
    s: string,
    x: number,
    y: number,
    size: number,
    { color = WHITE, face = plain, weight = 500, room = 1450, align = "left" as CanvasTextAlign } = {},
  ) => {
    c.textAlign = align;
    c.fillStyle = color;
    let px = size;
    const fit = () => {
      c.font = `${weight} ${px}px ${face}`;
      if ("letterSpacing" in c) c.letterSpacing = `${face === display ? (/^[≈−+]/.test(s) ? -0.012 : -0.046) * px : 0}px`;
      return c.measureText(s).width;
    };
    let wide = fit();
    while (wide > room && px > 16) {
      px--;
      wide = fit();
    }
    c.fillText(s, x, y);
    return wide;
  };
  const line = (x: number, y: number, x2: number, y2: number, color: string, width = 1, dash: number[] = []) => {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x2, y2);
    c.setLineDash(dash);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
    c.setLineDash([]);
  };
  const dot = (x: number, y: number, radius: number, color: string) => {
    c.fillStyle = color;
    c.beginPath();
    c.arc(x, y, radius, 0, Math.PI * 2);
    c.fill();
  };

  const { terms: t, simulated } = r;
  const { isPut, strike } = t;
  const trades = tradesAt(t, r.price);
  const base = isPut ? "USDC" : "BTC";
  const coins = `${fmtBtc8(t.sats)} BTC`;
  const day = new Date(r.expiry * 1000).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" });

  c.fillStyle = BLUE;
  c.fillRect(0, 0, W, 536);
  c.fillStyle = "#fcfcfa";
  c.fillRect(0, 536, W, H - 536);

  // The name, what this picture is, and the network.
  c.save();
  c.translate(78, 52);
  c.scale(68 / 304, 68 / 304);
  c.translate(-48, -120);
  c.fillStyle = WHITE;
  c.fill(new Path2D(MARK_PATH));
  c.restore();
  text("Writ Fi", 164, 91, 48, { face: display, weight: 700 });
  line(350, 51, 350, 96, "#ffffff65", 2);
  if (simulated) {
    c.fillStyle = LIME;
    c.beginPath();
    c.roundRect(380, 40, 264, 70, 9);
    c.fill();
    text("Simulation", 512, 89, 41, { color: INK, face: display, weight: 650, room: 240, align: "center" });
    text("No settlement", 670, 85, 31);
  } else text("Earn receipt", 382, 87, 35, { color: GHOST });
  text("GIWA Sepolia · Testnet", 1520, 85, 30, { room: 460, align: "right" });
  line(80, 143, 1520, 143, "#ffffff4d", 1.5);

  // The result in words.
  text(`${isPut ? "Put" : "Call"} option  ·  ${day}`, 80, 246, 32, { color: GHOST });
  const title = trades
    ? simulated
      ? `Would ${isPut ? "buy" : "sell"} BTC`
      : `${isPut ? "Bought" : "Sold"} BTC`
    : simulated
      ? `${base} would return`
      : `${base} returned`;
  text(title, 76, 362, 112, { face: display, weight: 600, room: 695 });
  const where = r.price === strike ? "at" : r.price > strike ? "above" : "below";
  text(
    trades ? `${coins} at ${usd(strike)}` : `${simulated ? "If BTC ends" : "BTC finished"} ${where} the target`,
    80,
    438,
    48,
    { color: LIME, face: display, weight: 540, room: 675 },
  );

  // The result against the price, next to holding the collateral, premium included.
  const shape = { isPut, strike, btc: Number(t.sats) / 1e8, premium: Number(t.premium) / 1e6 };
  const half = Math.max(strike * 0.022, Math.abs(r.price - strike) * 1.65, (shape.premium / shape.btc) * 2.6);
  const box = { left: 820, right: 1520, top: 247, bottom: 433 };
  const p = payoffPlot(shape, { low: Math.max(0, strike - half), high: strike + half }, box);
  const sx = p.x(r.price);
  const sy = p.y(payoffAt(shape, r.price));
  for (let i = 0; i <= 10; i++) line(box.left + i * 70, 229, box.left + i * 70, 443, "#ffffff38", 1.5, [3, 6]);
  for (let i = 1; i <= 3; i++) line(box.left, 247 + i * 46.5, box.right, 247 + i * 46.5, "#ffffff2a", 1.5, [3, 6]);
  c.beginPath();
  c.moveTo(p.flat.x, p.zero);
  c.lineTo(p.flat.x, p.flat.y);
  c.lineTo(p.target, box.top);
  c.lineTo(p.even, p.zero);
  c.fillStyle = "#e2ff8740";
  c.fill();
  c.save();
  c.beginPath();
  c.moveTo(p.falling.x, p.falling.y);
  c.lineTo(p.falling.x, p.zero);
  c.lineTo(p.even, p.zero);
  c.closePath();
  c.clip();
  c.fillStyle = "#ff9a8925";
  c.fillRect(box.left, p.zero, 700, box.bottom - p.zero);
  for (let x = 660; x < 1660; x += 11) line(x, 240, x + (isPut ? 117 : -117), 445, "#ff9a89b5", 1.9);
  c.restore();
  line(box.left, p.zero, box.right, p.zero, "#ffffffbc", 1.6, [7, 6]);
  line(box.left, 443, box.right, 443, "#ffffff6a", 1.5);
  line(p.target, 247, p.target, 443, LIME, 1.7, [5, 6]);
  const dash = simulated ? [18, 11] : [];
  line(p.falling.x, p.falling.y, p.even, p.zero, CORAL, 5.5, dash);
  line(p.even, p.zero, p.target, box.top, LIME, 5.5, dash);
  line(p.target, box.top, p.flat.x, p.flat.y, LIME, 5.5, dash);
  dot(p.target, box.top, 9, LIME);
  dot(p.target, box.top, 3.6, BLUE);
  text(`Target ${usd(strike)}`, Math.min(1400, Math.max(940, p.target)), 214, 26, { color: LIME, weight: 600, room: 325, align: "center" });
  text("0 USDC", isPut ? box.left : box.right, p.zero - 12, 19, { face: mono, room: 116, align: isPut ? "left" : "right" });
  line(sx, sy, sx, 452, WHITE, 2.3);
  dot(sx, sy, 18, "#ffffff30");
  dot(sx, sy, 12, WHITE);
  dot(sx, sy, 5.7, BLUE);
  text(`${simulated ? "Simulated" : "Expiry"} ${usd(r.price)}`, Math.min(1350, Math.max(990, sx)), 488, 26, {
    weight: 600,
    room: 334,
    align: "center",
  });

  // The figures.
  const figure = (x: number, label: string, value: string, room: number) => {
    text(label, x, 617, 30, { color: MUTED, weight: 450, room });
    text(value, x, 693, 54, { color: INK, face: display, weight: 600, room });
  };
  line(523, 594, 523, 707, RULE, 1.5);
  line(1040, 594, 1040, 707, RULE, 1.5);
  figure(80, simulated ? "Collateral required" : "Collateral locked", r.locked, 410);
  figure(571, simulated ? "Would receive" : trades ? "Received at settlement" : "Collateral returned", r.received, 438);
  figure(
    1088,
    simulated ? "Estimated opening premium" : "Premium received at opening",
    `${simulated ? "≈ " : ""}+${r.premium}`,
    432,
  );
  line(80, 754, 1520, 754, RULE, 1.5);
  const diff = versusHolding(t, Math.round(r.price));
  const wide = text(`${simulated ? "≈ " : ""}${r.difference}`, 80, 844, 44, {
    color: diff < 0n ? "#b7331f" : diff > 0n ? "#087058" : INK,
    face: display,
    weight: 600,
    room: 500,
  });
  text(`vs holding ${base}, including premium`, 104 + wide, 841, 29, { color: MUTED, weight: 450, room: 700 });
  text("writ.fi", 1520, 844, 40, { color: BLUE, face: display, weight: 620, room: 170, align: "right" });
  return canvas;
}

/** Offers the picture: the phone's share sheet where it takes files, a download elsewhere. False when neither works. */
export async function savePicture(r: EarnPicture): Promise<boolean> {
  const canvas = await draw(r);
  const day = new Date(r.expiry * 1000).toISOString().slice(0, 10);
  return !!canvas && offerPng(canvas, `writ-earn-${r.simulated ? "simulation" : "receipt"}-${day}.png`);
}

export async function offerPng(canvas: HTMLCanvasElement, name: string): Promise<boolean> {
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) return false;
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
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return true;
}
