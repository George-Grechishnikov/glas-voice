import {useEffect,useRef,useState} from 'react'


export function Handset({paused}:{paused:boolean}){
 const canvas=useRef<HTMLCanvasElement>(null)
 const [state,setState]=useState<'ready'|'fallback'|'loading'>('loading')
 useEffect(()=>{
  let dispose:(()=>void)|undefined, mounted=true
  import('./receiver.ts').then(({startReceiver})=>{
   if(!mounted||!canvas.current)return
   dispose=startReceiver(canvas.current)
   setState('ready')
  }).catch(()=>{if(mounted)setState('fallback')})
  return ()=>{mounted=false;dispose?.()}
 },[])
 return <div className={'handset handset-'+state}>
   <div className="cast-shadow"/>
   <canvas ref={canvas} data-pause={paused?'yes':'no'} title="Потяните, чтобы повернуть трубку" aria-label="Объёмная телефонная трубка"/>
   {state==='fallback'&&<svg viewBox="0 0 550 300" aria-hidden="true">
     <g transform="translate(255 138) rotate(23)"><path d="M206 10 Q240 40 270 15 T325 12 T400 -10" fill="none" stroke="#f74916" strokeWidth="10"/>
     <path d="M-203 30Q-201 -72 -5 -72T203 30" stroke="#fc4814" strokeWidth="69" strokeLinecap="round" fill="none"/>
     {[-1,1].map(side=><g key={side} transform={'translate('+side*184+' 30) rotate('+(side*16)+')'}><rect x="-65" y="-57" width="130" height="131" rx="50" fill="#fc4814"/>
     <ellipse rx="68" ry="51" cy="33" fill="#ac2504"/><ellipse rx="68" ry="51" cy="41" fill="#f84013"/><ellipse rx="48" ry="36" cy="40" fill="#e93505"/>
     {Array.from({length:12},(_,i)=><circle key={i} cx={29*Math.cos(i/6*Math.PI)} cy={40+20*Math.sin(i/6*Math.PI)} r="3" fill="#46180b"/>)}</g>)}</g></svg>}
 </div>
}
