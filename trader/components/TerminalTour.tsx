'use client';

import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {placeTourCard,readTourPreference,saveTourPreference,TOUR_STORAGE_KEY,tourContent,unionRects,type TourContext,type TourRect} from '../lib/tour';

const selectors = [
  '.chain td.on',
  '[data-tour="best-ask"], [data-tour="best-bid"]',
  '[data-testid="ticket-premium"], [data-tour="collateral"]',
  '[data-testid="tab-open"], [data-testid="tab-positions"]',
];
const fallback = ['.chain-panel','.book-panel','.ticket-panel','.account-bar'];
const pref = ['right','left','left','top'] as const;

function TourIcon({step}:{step:number}) {
  const paths = [
    <><path d="M5 5h14v14H5zM5 10h14M10 10v9"/><path d="m13 14 2 2 4-5"/></>,
    <><path d="M5 7h14M5 12h10M5 17h14"/><path d="m17 10 3 2-3 2M8 5 5 7l3 2"/></>,
    <><rect x="3" y="6" width="18" height="12" rx="3"/><path d="M3 10h18M7 14h4M16 14h1"/></>,
    <><path d="M5 4h14v16H5zM8 9h8M8 13h5"/><path d="m14 17 2 2 4-4"/></>,
  ];
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[step]}</svg>;
}
const TourArrow = () => <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg>;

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
      if(step===0)rects=[unionRects(rects)];
      const size=card.current?.getBoundingClientRect();
      const next={targets:rects,viewport,card:placeTourCard(rects,{width:size?.width||312,height:size?.height||290},viewport,pref[step])};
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
        <div className="tour-invite-top"><span className="tour-invite-symbol"><TourIcon step={0}/></span><span className="tour-eyebrow">A little guidance</span><button className="tour-dismiss" data-testid="tour-invite-skip" onClick={()=>dismiss('skipped')}>Skip</button></div><strong>New to options?</strong><p>Get to know your desk.<br/>Four steps. No wallet needed.</p><button className="tour-start" data-testid="tour-start" onClick={start}><span>Take a quick tour</span><TourArrow/></button>
      </aside>}
      {step!==null&&content&&<div className="terminal-tour" data-testid="terminal-tour">
        {geometry&&<svg className="tour-shade" width="100%" height="100%" aria-hidden="true">
          <defs><mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width={geometry.viewport.width} height={geometry.viewport.height}><rect width="100%" height="100%" fill="white"/>{geometry.targets.map((r,i)=><rect key={i} x={r.x} y={r.y} width={r.width} height={r.height} rx="7" fill="black"/>)}</mask></defs>
          <rect width="100%" height="100%" fill="rgba(2, 7, 16, .55)" mask={`url(#${mask})`}/>
          {geometry.targets.map((r,i)=><rect className="tour-ring" data-testid={`tour-ring-${i}`} key={`${step}-${i}`} x={r.x} y={r.y} width={r.width} height={r.height} rx="7"/>)}
        </svg>}
        <div ref={card} className="tour-card" role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-copy" tabIndex={-1} data-testid="tour-card" data-step={step+1} style={geometry?{left:geometry.card.x,top:geometry.card.y}:{visibility:'hidden'}}>
          {geometry&&<span className={`tour-arrow ${geometry.card.edge}`} aria-hidden="true" style={geometry.card.edge==='left'||geometry.card.edge==='right'?{top:geometry.card.arrow}:{left:geometry.card.arrow}}/>}
          <div className="tour-card-progress"><span className="tour-eyebrow">Quick tour</span><span>{step+1} of 4</span></div>
          <div className="tour-heading"><span className="tour-step-icon"><TourIcon step={step}/></span><h2 id="tour-title">{content.title}</h2></div>
          <div id="tour-copy" className="tour-copy">{content.paragraphs.map((p,i)=><p key={i}>{p}</p>)}</div>
          <div className="tour-card-actions"><button className="tour-back" data-testid="tour-back" disabled={step===0} onClick={()=>setStep(step-1)}>Back</button><button className="tour-next" data-testid="tour-next" onClick={()=>step===3?dismiss('finished'):setStep(step+1)}><span>{step===3?'Finish':'Next'}</span>{step===3?<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg>:<TourArrow/>}</button></div>
          <div className="tour-card-footer"><button className="tour-dismiss" data-testid="tour-skip" onClick={()=>dismiss('skipped')}>Skip tour</button><span>Esc to close</span></div>
          <div className="tour-progress-track" aria-hidden="true">{[0,1,2,3].map(i=><i key={i} className={i<=step?'complete':''}/>)}</div>
        </div>
      </div>}
    </>,document.body)}
  </>;
}
