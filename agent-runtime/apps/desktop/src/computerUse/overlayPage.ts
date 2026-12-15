import {
  AGENT_CURSOR_CLICK,
  AGENT_CURSOR_RING,
  AGENT_CURSOR_SCALE,
  agentCursorMarkup,
} from "@t3tools/shared/agentCursor";

const PROMO_TIP = Math.round(20 * AGENT_CURSOR_SCALE * 100) / 100;
const PROMO_W = Math.round(480 * AGENT_CURSOR_SCALE * 100) / 100;
const PROMO_H = Math.round(620 * AGENT_CURSOR_SCALE * 100) / 100;
const PROMO_ARROW_MARKUP = `<svg data-promo-cursor-arrow xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 620" style="position:absolute;left:${-PROMO_TIP}px;top:${-PROMO_TIP}px;width:${PROMO_W}px;height:${PROMO_H}px;overflow:visible;transform-origin:${PROMO_TIP}px ${PROMO_TIP}px;filter:drop-shadow(0 2px 4px rgba(0,0,0,.38));pointer-events:none;will-change:transform,opacity;display:none"><path d="M39 59 L408 370 L186 371 L39 552 Z" fill="#111" stroke="#fff" stroke-width="54" stroke-linejoin="miter" stroke-miterlimit="8"/></svg>`;

/**
 * Overlay window page reacting to main-process `glide` and `fadeOut` calls on a GPU
 * compositor layer. Promo style (`promo=1`) renders a clean cursor without pills or boxes.
 */
export const OVERLAY_HTML = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;pointer-events:none;user-select:none;-webkit-user-select:none}
.c{position:absolute;left:0;top:0;contain:layout style;will-change:transform}
.k{position:absolute;left:0;top:0;opacity:0;transform-origin:0 0;contain:layout style;will-change:transform,opacity}
.tags{position:absolute;left:${Math.round(340 * AGENT_CURSOR_SCALE)}px;top:${Math.round(470 * AGENT_CURSOR_SCALE)}px;display:flex;gap:4px;font:600 11px/14px -apple-system,BlinkMacSystemFont,sans-serif;white-space:nowrap;contain:layout style}
.tag,.pill{padding:2px 7px;border-radius:999px;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.tag{color:#222;border:1px solid #222}
.pill{background:#222;border:1px solid rgba(255,255,255,.35);color:#fff;opacity:0;will-change:transform,opacity}
.scroll{position:absolute;left:-34px;top:2px;width:24px;height:24px;opacity:0;will-change:transform,opacity}
.hl{position:absolute;left:0;top:0;box-sizing:border-box;border-radius:8px;border:2px solid #c79ff7;box-shadow:0 0 0 3px rgba(142,205,240,.45);opacity:0;contain:strict;will-change:transform,opacity}
[data-agent-cursor-ring],[data-agent-cursor-arrow],[data-promo-cursor-arrow]{will-change:transform,opacity}
</style>
<template id="cursor"><div class="hl"></div><div class="c"><div class="k">
${AGENT_CURSOR_RING}
<svg class="scroll" viewBox="0 0 24 24" fill="none" stroke="#222" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6-6 6 6M6 21l6-6 6 6" stroke="#fff" stroke-width="5.5"/><path d="M6 9l6-6 6 6M6 21l6-6 6 6"/></svg>
${agentCursorMarkup("stripes")}
${PROMO_ARROW_MARKUP}
<div class="tags"><span class="tag"></span><span class="pill"></span></div>
</div></div></template>
<script>
const template=document.getElementById("cursor");
const reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
const CLICK=${JSON.stringify(AGENT_CURSOR_CLICK)};
const r2=(v)=>Math.round(v*100)/100;
const at=(x,y)=>"translate3d("+r2(x)+"px,"+r2(y)+"px,0)";
const TONES=["#c79ff7","#8ecdf0","#f5a9cc","#a6e3bf"];
const SCROLL_ROTATION={scrollUp:0,scrollRight:90,scrollDown:180,scrollLeft:270};
const cursors=new Map();
function cursorFor(id){
  let cur=cursors.get(id);
  if(cur)return cur;
  const root=template.content.cloneNode(true);
  const q=(s)=>root.querySelector(s);
  const rings=root.querySelectorAll("[data-agent-cursor-ring]");
  cur={hl:q(".hl"),c:q(".c"),k:q(".k"),arrow:q("[data-agent-cursor-arrow]"),promoArrow:q("[data-promo-cursor-arrow]"),tags:q(".tags"),tag:q(".tag"),pill:q(".pill"),scroll:q(".scroll"),
    r1:rings[0],r2:rings[1],motion:null,fade:null,hlAnim:null,pillAnim:null,scrollAnim:null,r1Anim:null,r2Anim:null,press1:null,press2:null,
    r1AnimC:"",r2AnimC:"",toneBg:"",hlW:-1,hlH:-1,visible:false,promo:false};
  document.body.appendChild(root);
  cursors.set(id,cur);
  return cur;
}
function cancel(cur,key){
  const a=cur[key];
  if(a){cur[key]=null;a.cancel();}
}
function play(cur,key,el,kf,opts){
  cancel(cur,key);
  const a=el.animate(kf,opts);
  cur[key]=a;
  a.finished.then(()=>{if(cur[key]===a)cur[key]=null;},()=>{});
  return a;
}
function show(cur){
  if(cur.visible)return;
  cur.visible=true;
  if(cur.fade)cur.fade.cancel();
  cur.fade=cur.k.animate([{opacity:0,transform:"scale(.6)"},{opacity:1,transform:"none"}],{duration:reduce?0:200,easing:"cubic-bezier(.2,.9,.3,1.25)",fill:"forwards"});
}
window.fadeOut=(id)=>{
  const cur=cursors.get(id);
  if(!cur||!cur.visible)return;
  cur.visible=false;
  if(cur.fade)cur.fade.cancel();
  cur.fade=cur.k.animate([{opacity:1},{opacity:0}],{duration:280,easing:"ease-in",fill:"forwards"});
};
function ripple(cur,key,ring,delay,color){
  const cKey=key+"C";
  if(cur[cKey]!==color){cur[cKey]=color;ring.style.borderColor=color;}
  play(cur,key,ring,CLICK.ripple.keyframes,{...CLICK.ripple.timing,delay});
}
function press(cur,key,delay){
  play(cur,key,cur.promo?cur.promoArrow:cur.arrow,CLICK.press.keyframes,{...CLICK.press.timing,delay});
}
function highlight(cur,bounds,strength,duration){
  if(!bounds)return;
  cur.hl.style.transform="translate3d("+r2(bounds[0]-3)+"px,"+r2(bounds[1]-3)+"px,0)";
  const w=r2(bounds[2]+6),h=r2(bounds[3]+6);
  if(cur.hlW!==w){cur.hlW=w;cur.hl.style.width=w+"px";}
  if(cur.hlH!==h){cur.hlH=h;cur.hl.style.height=h+"px";}
  play(cur,"hlAnim",cur.hl,[{opacity:0},{opacity:strength,offset:.15},{opacity:strength,offset:.7},{opacity:0}],{duration,easing:"ease-out"});
}
function applyStyle(cur,isPromo){
  if(cur.promo===isPromo)return;
  cur.promo=isPromo;
  cur.tags.style.display=isPromo?"none":"";
  cur.arrow.style.display=isPromo?"none":"";
  cur.promoArrow.style.display=isPromo?"":"none";
  if(isPromo){cancel(cur,"hlAnim");cancel(cur,"pillAnim");cancel(cur,"scrollAnim");}
}
function cue(cur,kind,label,bounds){
  if(cur.promo){
    if(reduce)return;
    const ringColor="rgba(255,255,255,.85)";
    if(kind==="click"){cancel(cur,"press2");cancel(cur,"r2Anim");press(cur,"press1",0);ripple(cur,"r1Anim",cur.r1,0,ringColor);}
    else if(kind==="doubleClick"){press(cur,"press1",0);press(cur,"press2",220);ripple(cur,"r1Anim",cur.r1,0,ringColor);ripple(cur,"r2Anim",cur.r2,220,ringColor);}
    else if(kind==="rightClick"||kind==="menu"){cancel(cur,"press2");cancel(cur,"r2Anim");press(cur,"press1",0);ripple(cur,"r1Anim",cur.r1,0,ringColor);}
    return;
  }
  if(label){
    if(cur.pill.textContent!==label)cur.pill.textContent=label;
    play(cur,"pillAnim",cur.pill,reduce?[{opacity:1},{opacity:1,offset:.8},{opacity:0}]:[{opacity:0,transform:"translateX(-3px)"},{opacity:1,transform:"none",offset:.12},{opacity:1,offset:.8},{opacity:0}],{duration:1500,easing:"ease-out"});
  }
  if(kind==="menu"||kind==="type")highlight(cur,bounds,1,1300);
  else if(kind==="look")highlight(cur,bounds,.55,1100);
  // Labels and highlights only fade; reduced motion skips presses, ripples and scroll arrows.
  if(reduce)return;
  if(kind==="click"){cancel(cur,"press2");cancel(cur,"r2Anim");press(cur,"press1",0);ripple(cur,"r1Anim",cur.r1,0,"#c79ff7");}
  else if(kind==="doubleClick"){press(cur,"press1",0);press(cur,"press2",220);ripple(cur,"r1Anim",cur.r1,0,"#c79ff7");ripple(cur,"r2Anim",cur.r2,220,"#8ecdf0");}
  else if(kind==="rightClick"||kind==="menu"){cancel(cur,"press2");cancel(cur,"r2Anim");press(cur,"press1",0);ripple(cur,"r1Anim",cur.r1,0,"#8ecdf0");}
  else if(kind in SCROLL_ROTATION){
    const r="rotate("+SCROLL_ROTATION[kind]+"deg) ";
    play(cur,"scrollAnim",cur.scroll,[{opacity:0,transform:r+"translateY(5px)"},{opacity:1,transform:r+"translateY(0)",offset:.3},{opacity:0,transform:r+"translateY(-7px)"}],{duration:650,iterations:2,easing:"ease-in-out"});
  }
}
function buildFrames(fx,fy,tx,ty,vx,vy,bow,duration,steps){
  const dx=tx-fx,dy=ty-fy,dist=Math.hypot(dx,dy);
  const nx=dist===0?0:-dy/dist,ny=dist===0?0:dx/dist;
  const tvx=duration*vx,tvy=duration*vy;
  const frames=new Array(steps+1);
  for(let i=0;i<=steps;i++){
    if(i===steps){frames[i]={transform:at(tx,ty)};continue;}
    const u=i/steps,u2=u*u,u3=u2*u,om=1-u;
    const h00=2*u3-3*u2+1,h10=u3-2*u2+u,h01=-2*u3+3*u2;
    const bump=bow*16*u2*om*om;
    frames[i]={transform:at(h00*fx+h10*tvx+h01*tx+bump*nx,h00*fy+h10*tvy+h01*ty+bump*ny)};
  }
  return frames;
}
// Cubic Hermite glide in display-local px; keyframes are computed locally so IPC stays scalar.
window.glide=(id,fx,fy,tx,ty,vx,vy,bow,duration,steps,kind,label,bounds,name,tone,promo)=>{
  const cur=cursorFor(id);
  const isPromo=Boolean(promo);
  applyStyle(cur,isPromo);
  if(!isPromo){
    if(cur.tag.textContent!==name)cur.tag.textContent=name;
    const bg=TONES[tone%TONES.length];
    if(cur.toneBg!==bg){cur.toneBg=bg;cur.tag.style.background=bg;}
  }
  cancel(cur,"motion");
  cur.c.style.transform=at(tx,ty);
  show(cur);
  if(reduce||duration<=0||steps<1){if(kind)cue(cur,kind,label,bounds);return;}
  const frames=buildFrames(fx,fy,tx,ty,vx,vy,bow,duration,steps);
  const motion=cur.c.animate(frames,{duration,easing:"linear"});
  cur.motion=motion;
  motion.finished.then(()=>{if(cur.motion===motion){cur.motion=null;if(kind)cue(cur,kind,label,bounds);}},()=>{});
};
</script>`;
