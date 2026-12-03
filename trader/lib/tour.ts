export const TOUR_STORAGE_KEY = 'writ.trader.tour.v1.dismissed';
export type TourPreference = { dismissed: boolean; canInvite: boolean };
export function readTourPreference(storage: Pick<Storage, 'getItem'>): TourPreference {
  try { return { dismissed: storage.getItem(TOUR_STORAGE_KEY) !== null, canInvite: true }; }
  catch { return { dismissed: false, canInvite: false }; } // manual help still works without storage
}
export function saveTourPreference(storage: Pick<Storage, 'setItem'>, outcome: 'skipped' | 'finished') {
  try { storage.setItem(TOUR_STORAGE_KEY, outcome); } catch { /* private/blocked storage: no automatic invitation */ }
}
export type TourContext = {
  type: 'call' | 'put'; strike: number; expiry: number;
  side: 'buy' | 'sell'; lots: number; premium: string | null;
  collateral: string; offsets: boolean;
  bid: number | null; ask: number | null;
};
const price = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 2 });
const quote = (x: number | null) => x != null && Number.isFinite(x) && x > 0 ? price(x) : null;
export function tourContent(step: number, c: TourContext) {
  const date = new Date(c.expiry * 1000).toISOString();
  const expiry = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(c.expiry * 1000));
  switch (step) {
    case 0: return { title: 'Choose a contract', paragraphs: [
      `This ${c.type} pays out if BTC finishes ${c.type === 'call' ? 'above' : 'below'} $${price(c.strike)} at expiry.`,
      `The strike is $${price(c.strike)}. This contract expires ${expiry} at ${date.slice(11,16)} UTC.`,
    ] };
    case 1: return { title: 'Read the market', paragraphs: [
      'The ask is the lowest price a seller is offering. The bid is the highest price a buyer is offering.',
      `${quote(c.ask) ? `Best ask: ${quote(c.ask)} tUSDC / BTC.` : 'No ask is shown right now.'} ${quote(c.bid) ? `Best bid: ${quote(c.bid)} tUSDC / BTC.` : 'No bid is shown right now.'}`,
    ] };
    case 2: return { title: 'Understand the premium', paragraphs: [
      Number.isInteger(c.lots) && c.lots > 0 ? `${c.lots} lot${c.lots === 1 ? '' : 's'} = ${(c.lots * 0.01).toFixed(2)} BTC.` : 'Each lot represents 0.01 BTC.',
      c.premium ? c.side === 'buy' ? `At your limit, you pay up to ${c.premium} tUSDC.` : `At your limit, you receive at least ${c.premium} tUSDC. Additional collateral to lock: ${c.collateral} tUSDC.` : 'Enter a valid amount and limit to see the total premium.',
      c.side === 'buy' ? 'For a new long option, the most you can lose is the premium you pay.' : c.offsets ? 'This sell offsets your existing long first; only additional short exposure needs new collateral.' : 'Selling a new option locks collateral and can lose more than the premium received.',
    ] };
    default: return { title: 'Find your order', paragraphs: [
      'The unfilled part appears in Open orders. Filled amounts appear in Positions.',
      'Use Close to place an exit order before expiry. It still needs a matching counter-order.',
      'No wallet is needed to finish this tour.',
    ] };
  }
}

export type TourRect = { x: number; y: number; width: number; height: number };
export function unionRects(rects: TourRect[]): TourRect {
  const x = Math.min(...rects.map(r=>r.x)), y = Math.min(...rects.map(r=>r.y));
  return { x, y, width: Math.max(...rects.map(r=>r.x+r.width))-x, height: Math.max(...rects.map(r=>r.y+r.height))-y };
}
export function overlapArea(a: TourRect, b: TourRect) {
  return Math.max(0, Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x)) * Math.max(0, Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
}
export function placeTourCard(targets: TourRect[], size: { width: number; height: number }, viewport: { width: number; height: number }, preferred: 'left' | 'right' | 'top' | 'bottom') {
  const t=unionRects(targets), gap=16, margin=16;
  const w=Math.min(size.width,viewport.width-margin*2), h=Math.min(size.height,viewport.height-margin*2);
  const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));
  const raw={
    right:{x:t.x+t.width+gap,y:t.y+(t.height-h)/2},
    left:{x:t.x-w-gap,y:t.y+(t.height-h)/2},
    bottom:{x:t.x+(t.width-w)/2,y:t.y+t.height+gap},
    top:{x:t.x+(t.width-w)/2,y:t.y-h-gap},
  };
  const sides=[preferred,...(['left','right','top','bottom'] as const).filter(s=>s!==preferred)];
  const candidates=sides.map(side=>{
    const ideal=raw[side];
    const box={x:clamp(ideal.x,margin,viewport.width-w-margin),y:clamp(ideal.y,margin,viewport.height-h-margin),width:w,height:h};
    return {side,box,overlap:targets.reduce((n,r)=>n+overlapArea(box,r),0),shift:Math.abs(box.x-ideal.x)+Math.abs(box.y-ideal.y)};
  });
  // A horizontal viewport clamp should not discard a safe preferred side.
  const best=candidates[0].overlap===0 ? candidates[0] : candidates.find(c=>c.overlap===0&&c.shift===0) ?? candidates.sort((a,b)=>a.overlap-b.overlap||a.shift-b.shift)[0];
  const edge=({right:'left',left:'right',top:'bottom',bottom:'top'} as const)[best.side];
  const primary=targets[0];
  const arrow=edge==='left'||edge==='right' ? clamp(primary.y+primary.height/2-best.box.y,20,h-20) : clamp(primary.x+primary.width/2-best.box.x,20,w-20);
  return {...best.box,edge,arrow};
}
