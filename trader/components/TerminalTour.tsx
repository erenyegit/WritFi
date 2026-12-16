'use client';

import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {placeTourCard,readTourPreference,saveTourPreference,TOUR_STORAGE_KEY,tourContent,unionRects,type TourContext,type TourRect} from '../lib/tour';

const selectors = [
  '.chain td.on',
  '[data-tour="best-ask"], [data-tour="best-bid"]',
  '[data-testid="ticket-premium"], [data-tour="collateral"]',
  '[data-tour="position-tabs"]',
];
const fallback = ['.chain-panel','.book-panel','.ticket-panel','.account-bar'];
const pref = ['right','left','left','top'] as const;
const STEP_NAMES = ['Contract','Market','Premium','Orders'] as const;

function Compass() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/></svg>;
}

type Geometry={targets:TourRect[];card:ReturnType<typeof placeTourCard>;viewport:{width:number;height:number}};
export default function TerminalTour({ready,blocked,context,contractId}:{ready:boolean;blocked:boolean;context:TourContext|null;contractId:string|null}) {
  const [preference,setPreference]=useState<{dismissed:boolean;canInvite:boolean}|null>(null);
  const [invite,setInvite]=useState(false);
  const [step,setStep]=useState<number|null>(null);
  const [geometry,setGeometry]=useState<Geometry|null>(null);
  const card=useRef<HTMLDivElement>(null),help=useRef<HTMLDetailsElement>(null);
  const mask=useId().replaceAll(':','');
  const active=step!==null;
  const content=context&&step!==null?tourContent(step,context):null;

  useEffect(()=>{
    try { setPreference(readTourPreference(window.localStorage)); }
    catch { setPreference({dismissed:false,canInvite:false}); }
    const change=(e:StorageEvent)=>{if(e.key===TOUR_STORAGE_KEY&&e.newValue!==null){setPreference({dismissed:true,canInvite:true});setInvite(false);}};
    window.addEventListener('storage',change);return()=>window.removeEventListener('storage',change);
  },[]);
  useEffect(()=>{
    if(!ready||blocked||!preference?.canInvite||preference.dismissed||active)return;
    const timer=setTimeout(()=>setInvite(true),800);
    return()=>clearTimeout(timer);
  },[ready,blocked,preference,active]);

  const dismiss=useCallback((outcome:'skipped'|'finished')=>{
    try{saveTourPreference(window.localStorage,outcome);}catch{/* no storage */}
    setPreference({dismissed:true,canInvite:true});setInvite(false);setStep(null);setGeometry(null);
  },[]);
  const start=()=>{
    if(!ready||blocked)return;
    if(help.current)help.current.open=false;
    setInvite(false);setGeometry(null);setStep(0);
  };

  // Only starting/ending the tour changes focus/inert. Market ticks do not.
  useEffect(()=>{
    if(!active)return;
    const app=document.querySelector<HTMLElement>('.app');
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const wasInert=app?.inert??false, wasHidden=app?.getAttribute('aria-hidden')??null;
    const scrolls=[...document.querySelectorAll<HTMLElement>('.chain-panel .scroll,.book-panel .fill-inner,.ticket-panel > .scroll')].map(el=>({el,top:el.scrollTop,left:el.scrollLeft}));
    card.current?.focus();
    if(app){app.inert=true;app.setAttribute('aria-hidden','true');}
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss('skipped');return;}
      if(e.key!=='Tab')return;
      const buttons=[...card.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[]];
      if(!buttons.length)return;
      const at=buttons.indexOf(document.activeElement as HTMLButtonElement);
      if(e.shiftKey&&(at<=0)){e.preventDefault();buttons.at(-1)?.focus();}
      else if(!e.shiftKey&&(at===-1||at===buttons.length-1)){e.preventDefault();buttons[0].focus();}
    };
    window.addEventListener('keydown',key,true);
    return()=>{
      window.removeEventListener('keydown',key,true);
      if(app){app.inert=wasInert;if(wasHidden===null)app.removeAttribute('aria-hidden');else app.setAttribute('aria-hidden',wasHidden);}
      for(const s of scrolls){s.el.scrollTop=s.top;s.el.scrollLeft=s.left;}
      if(previous?.isConnected&&previous.getClientRects().length)previous.focus();
      else help.current?.querySelector<HTMLElement>('summary')?.focus();
    };
  },[active,dismiss]);

  // The first measurement makes the card visible; focusing the initially
  // hidden card is ignored by browsers. Retry only while focus is outside it.
  useEffect(()=>{
    if(active && geometry && card.current &&
      (document.activeElement === document.body || document.querySelector('.app')?.contains(document.activeElement))) card.current.focus();
  },[active,geometry]);
  useEffect(()=>{ if(active && !context) { setStep(null); setGeometry(null); } },[active,context]);

  // Geometry follows layout/scroll, but the ring DOM key is only the step.
  // Price updates can change text without replaying its one-shot animation.
  useLayoutEffect(()=>{
    if(step===null)return;
    let frame=0;
    const elements=()=>{
      const found=[...document.querySelectorAll<HTMLElement>(selectors[step])];
      return found.length?found:[...document.querySelectorAll<HTMLElement>(fallback[step])];
    };
    const targets=elements();
    for(const target of targets)target.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
    const measure=()=>{
      const viewport={width:window.innerWidth,height:window.innerHeight};
      let rects=elements().map(el=>el.getBoundingClientRect()).filter(r=>r.width>0&&r.height>0).map(r=>({x:Math.max(6,r.x-7),y:Math.max(6,r.y-7),width:Math.min(r.right+7,viewport.width-6)-Math.max(6,r.x-7),height:Math.min(r.bottom+7,viewport.height-6)-Math.max(6,r.y-7)})).filter(r=>r.width>0&&r.height>0);
      if(!rects.length)return;
      if(step===0 || step===3)rects=[unionRects(rects)];
      const size=card.current?.getBoundingClientRect();
      const next={targets:rects,viewport,card:placeTourCard(rects,{width:size?.width||320,height:size?.height||300},viewport,pref[step])};
      setGeometry(old=>JSON.stringify(old)===JSON.stringify(next)?old:next);
    };
    const schedule=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(measure);};
    const observer=new ResizeObserver(schedule);
    for(const t of targets)observer.observe(t);
    if(card.current)observer.observe(card.current);
    measure();
    document.addEventListener('scroll',schedule,true);window.addEventListener('resize',schedule);
    return()=>{observer.disconnect();cancelAnimationFrame(frame);document.removeEventListener('scroll',schedule,true);window.removeEventListener('resize',schedule);};
  },[step,contractId,context?.side]);

  return <>
    <details className="tour-help" ref={help}>
      <summary aria-label="Help and tour" title="Help and terminal tour">?</summary>
      <div className="tour-help-menu"><strong>Get to know the terminal</strong><span>Four steps. No wallet needed.</span><button className="btn" data-testid="tour-restart" disabled={!ready||blocked} onClick={start}>Take a quick tour</button></div>
    </details>
    {preference&&createPortal(<>
      {invite&&!active&&ready&&!blocked&&<aside className="tour-invite" data-testid="tour-invite" aria-label="Terminal introduction">
        <div className="tour-invite-top"><span className="tour-badge" aria-hidden="true"><Compass/></span><span className="tour-eyebrow">Quick tour · 4 steps</span><button className="tour-dismiss" data-testid="tour-invite-skip" onClick={()=>dismiss('skipped')}>Skip</button></div>
        <strong>New to options?</strong>
        <p>Get to know your desk in four short steps. No wallet needed.</p>
        <ol className="tour-invite-steps" aria-label="Tour steps">{STEP_NAMES.map((name,i)=><li key={name}><span>{i+1}</span>{name}</li>)}</ol>
        <button className="tour-start" data-testid="tour-start" onClick={start}>Take a quick tour<span aria-hidden="true">→</span></button>
      </aside>}
      {step!==null&&content&&<div className="terminal-tour" data-testid="terminal-tour">
        {geometry&&<svg className="tour-shade" width="100%" height="100%" aria-hidden="true">
          <defs><mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width={geometry.viewport.width} height={geometry.viewport.height}><rect width="100%" height="100%" fill="white"/>{geometry.targets.map((r,i)=><rect key={i} x={r.x} y={r.y} width={r.width} height={r.height} rx="7" fill="black"/>)}</mask></defs>
          <rect width="100%" height="100%" fill="rgba(10, 10, 9, .64)" mask={`url(#${mask})`}/>
          {geometry.targets.map((r,i)=><rect className="tour-ring" data-final-step={step===3} data-testid={`tour-ring-${i}`} key={`${step}-${i}`} x={r.x} y={r.y} width={r.width} height={r.height} rx="7"/>)}
        </svg>}
        <div ref={card} className="tour-card" role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-copy" tabIndex={-1} data-testid="tour-card" data-step={step+1} style={geometry?{left:geometry.card.x,top:geometry.card.y}:{visibility:'hidden'}}>
          {geometry&&<span className={`tour-arrow ${geometry.card.edge}`} aria-hidden="true" style={geometry.card.edge==='left'||geometry.card.edge==='right'?{top:geometry.card.arrow}:{left:geometry.card.arrow}}/>}
          <div className="tour-steps" aria-hidden="true">{STEP_NAMES.map((name,i)=><i key={name} className={i<step?'done':i===step?'current':''}/>)}</div>
          <div className="tour-card-progress"><span className="tour-eyebrow">Step {step+1} of 4 · {STEP_NAMES[step]}</span></div>
          <div className="tour-heading"><span className="tour-step-number" aria-hidden="true">{step+1}</span><h2 id="tour-title">{content.title}</h2></div>
          <div id="tour-copy" className="tour-copy">{content.paragraphs.map((p,i)=><p key={i}>{p}</p>)}</div>
          <div className="tour-card-actions"><button className="tour-back" data-testid="tour-back" disabled={step===0} onClick={()=>setStep(step-1)}>Back</button><button className="tour-next" data-testid="tour-next" onClick={()=>step===3?dismiss('finished'):setStep(step+1)}>{step===3?'Finish':'Next'}<span aria-hidden="true">{step===3?'✓':'→'}</span></button></div>
          <div className="tour-card-footer"><button className="tour-dismiss" data-testid="tour-skip" onClick={()=>dismiss('skipped')}>Skip tour</button><span>Esc to close</span></div>
        </div>
      </div>}
    </>,document.body)}
  </>;
}
