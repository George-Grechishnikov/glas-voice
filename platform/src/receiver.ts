import * as T from 'three'

// The shell is one smooth solid. Blend two angled earpieces into a curved,
// rounded-rectangle grip, and polygonise just the surface cells on a fixed grid.
const pitch=.275, c=Math.cos(pitch),s=Math.sin(pitch), center=2.19
const blend=(a:number,b:number,k:number)=>{
  const h=Math.max(k-Math.abs(a-b),0)/k
  return Math.min(a,b)-h*h*k*.25
}
function body(x:number,y:number,z:number){
  x=Math.abs(x)
  const q=Math.min(2,x)**2
  const p=Math.abs(y-.895+.078*q+.007*q*q)-(.112+.017*q)
  const w=Math.abs(z)-(.201+.013*q)
  const grip=Math.hypot(Math.max(0,p),Math.max(0,w),Math.max(x-1.96,0))+Math.min(Math.max(p,w,x-1.96),0)-.186
  const u=(x-center)*c-(y+.18)*s, v=(x-center)*s+(y+.18)*c
  const r=Math.hypot(u,z)
  const outer=r-.715+.14*v
  const back=v-.775+.22*r*r
  const cup=Math.max(-v-.265,-blend(-outer,-back,.41))
  return blend(grip,cup,.513)
}
function shell(){
  const nx=191,ny=65,nz=57, dx=1/30, sy=nx, sz=nx*ny
  const geom=new T.BufferGeometry(), field=new Float32Array(nx*ny*nz)
  const ids=new Uint32Array(field.length), coords:number[]=[],ns:number[]=[],indices:number[]=[]
  const val=(x:number,y:number,z:number)=>body((x-95)*dx,(y-23)*dx,(z-28)*dx)
  for(let z=0,i=0;z<nz;z++)for(let y=0;y<ny;y++)for(let x=0;x<nx;x++)field[i++]=val(x,y,z)
  const sides=[1,sy,sz],offsets=[0,1,sy,sy+1,sz,sz+1,sz+sy,sz+sy+1]
  for(let z=0;z<nz-1;z++)for(let y=0;y<ny-1;y++)for(let x=0;x<nx-1;x++){
    const i=x+y*sy+z*sz, neg=field[i]<0
    let mask=0
    for(let n=0;n<8;n++)if(field[i+offsets[n]]<0)mask|=1<<n
    if(mask===0||mask===255)continue
    let X=0,Y=0,Z=0,num=0
    for(let n=0;n<8;n++)for(let d=0;d<3;d++){
      if(n&(1<<d))continue
      const k=i+offsets[n],a=field[k],b=field[k+sides[d]]
      if((a<0)===(b<0))continue
      const f=a/(a-b)
      X+=(n&1)+(d===0?f:0);Y+=((n>>1)&1)+(d===1?f:0);Z+=(n>>2)+(d===2?f:0);num++
    }
    const a=x+X/num,b=y+Y/num,d=z+Z/num
    const id=coords.length/3
    coords.push((a-95)*dx,(b-23)*dx,(d-28)*dx)
    const normal=new T.Vector3(val(a+.65,b,d)-val(a-.65,b,d),val(a,b+.65,d)-val(a,b-.65,d),val(a,b,d+.65)-val(a,b,d-.65)).normalize()
    ns.push(...normal.toArray())
    ids[i]=id
    for(let j=0;j<3;j++){
      if(neg===(field[i+sides[j]]<0))continue
      const ii=i-sides[(j+1)%3],jj=i-sides[(j+2)%3],op=ids[ii+jj-i]
      if(neg)indices.push(id,ids[ii],op,id,op,ids[jj])
      else indices.push(id,op,ids[ii],id,ids[jj],op)
    }
  }
  geom.setIndex(indices)
  geom.setAttribute('position',new T.Float32BufferAttribute(coords,3))
  geom.setAttribute('normal',new T.Float32BufferAttribute(ns,3))
  return geom
}

function studio(){
  const w=384,h=192,data=new Float32Array(w*h*4)
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const u=x/w,v=y/h
    let l=.015+.32*v
    // Large overhead softbox, two edge strips and a bounce card.
    for(const [a,b,xr,yr,power] of [[.28,.70,.18,.062,6],[.55,.61,.027,.193,4],[.08,.46,.015,.19,4],[.88,.75,.19,.015,8],[.72,.26,.125,.095,1.1],[.47,.31,.05,.009,3.8]]){
      const X=Math.min(Math.abs(u-a),1-Math.abs(u-a))/xr,Y=(v-b)/yr
      l+=power*Math.exp(-(X**4)-(Y**4))
    }
    data.set([l,l*.985,l*.96,1],(x+y*w)*4)
  }
  const tex=new T.DataTexture(data,w,h,T.RGBAFormat,T.FloatType)
  tex.mapping=T.EquirectangularReflectionMapping;tex.needsUpdate=true
  return tex
}

function mesh(parent:T.Object3D,geom:T.BufferGeometry,material:T.Material){
  const m=new T.Mesh(geom,material)
  parent.add(m);return m
}
function lathe(parent:T.Object3D,points:number[][],material:T.Material){
  const geo=new T.LatheGeometry(points.map(([x,y])=>new T.Vector2(x,y)),112)
  return mesh(parent,geo,material)
}
function receiver(){
  const group=new T.Group()
  const plastic=new T.MeshStandardMaterial({color:0xf83e07,roughness:.215,metalness:.11,envMapIntensity:.83})
  const lip=plastic.clone();lip.roughness=.205
  const seam=new T.MeshStandardMaterial({color:0x85200a,roughness:.6})
  const deep=new T.MeshStandardMaterial({color:0x2a0a03,roughness:.77})
  mesh(group,shell(),plastic)
  for(const sign of [-1,1]){
    const ear=new T.Group()
    ear.position.set(center*sign,-.18,0);ear.rotation.z=-pitch*sign;group.add(ear)
    lathe(ear,[[.001,-.335],[.74,-.335],[.745,-.255],[.69,-.21]],seam)
    lathe(ear,[[0,-.55],[.29,-.556],[.44,-.579],[.51,-.607],[.564,-.642],[.596,-.668],[.632,-.684],[.675,-.688],[.716,-.683],[.747,-.67],[.778,-.644],[.797,-.60],[.802,-.574],[.802,-.401],[.797,-.365],[.787,-.341],[.766,-.322],[.745,-.312],[.69,-.311],[.62,-.31]],lip)
    const holes=sign===1?[[0,1],[.131,7],[.259,13],[.389,19]]:[[0,1],[.146,6],[.292,12]]
    for(const [rad,count] of holes)for(let k=0;k<count;k++){
      const a=k*Math.PI*2/count+(count%2===0?.105:.38)
      const g=new T.Group()
      g.position.set(rad*Math.cos(a),-.551-.006*(rad/.29)**2-.02*(rad/.44)**6,rad*Math.sin(a))
      if(rad>.01)g.quaternion.setFromUnitVectors(new T.Vector3(0,1,0),new T.Vector3(Math.cos(a)*rad*.26,1,Math.sin(a)*rad*.26).normalize())
      ear.add(g)
      const hole=mesh(g,new T.CircleGeometry(.039,20),deep)
      hole.rotation.x=Math.PI/2;hole.position.y=-.005
      const bevel=mesh(g,new T.TorusGeometry(.041,.006,6,24),seam)
      bevel.rotation.x=Math.PI/2;bevel.position.y=-.004
    }
    for(const r of [.455,.477]){
      const ring=mesh(ear,new T.TorusGeometry(r,.004,6,96),seam)
      ring.rotation.x=Math.PI/2;ring.position.y=r===.455?-.584:-.594
    }
  }
  return group
}

function cord(group:T.Group){
  const wire=new T.MeshStandardMaterial({color:0xec390a,metalness:.03,roughness:.305,envMapIntensity:.95})
  const plug=new T.Group();plug.position.set(2.84,-.25,0);plug.rotation.z=-Math.PI*.57
  const pts=[[0,-.14],[.133,-.14],[.132,.069],[.123,.092]]
  for(let i=0;i<5;i++){
    const y=.092+i*.055,r=.114-i*.008
    pts.push([r-.02,y],[r-.02,y+.015],[r,y+.018],[r,y+.048])
  }
  pts.push([.06,.38],[.055,.43]);lathe(plug,pts,wire);group.add(plug)
  const out=plug.localToWorld(new T.Vector3(0,.39,0))
  const points=[out]
  for(let i=0;i<=540;i++){
    const t=i/540,angle=t*2*Math.PI*19.5,amp=.196*Math.min(1,t*13)
    const X=3.54+3.45*t,Y=-.48+.85*t+.13*Math.sin(t*5)
    points.push(new T.Vector3(X-.29*amp*Math.cos(angle),Y+amp*Math.cos(angle),amp*Math.sin(angle)))
  }
  mesh(group,new T.TubeGeometry(new T.CatmullRomCurve3(points),780,.058,10),wire)
}

export function startReceiver(canvas:HTMLCanvasElement){
  const scene=new T.Scene()
  const camera=new T.OrthographicCamera(-4,4,2.4,-2.4,.1,80);camera.position.set(0,0,15)
  const renderer=new T.WebGLRenderer({canvas,alpha:true,antialias:true,powerPreference:'low-power'})
  renderer.setClearColor(0,0)
  const lights=studio();scene.environment=lights
  scene.add(new T.HemisphereLight(0xfffcf5,0xffcfab,.66))
  const key=new T.DirectionalLight(0xfffaf7,2.15)
  key.position.set(-5,7,4);scene.add(key)
  const rim=new T.DirectionalLight(0xfff0cf,.86);rim.position.set(5,2,-3);scene.add(rim)
  const object=receiver();cord(object);scene.add(object)
  let frame=0,prev=0,t=0,visible=true,down=false
  const reduced=matchMedia('(prefers-reduced-motion: reduce)')
  let rx=0,ry=0,x=0,y=0,lastX=0,lastY=0
  function render(now:number){
    frame=0
    if(!visible||document.hidden)return
    if(now-prev<31&&!down){frame=requestAnimationFrame(render);return}
    const dt=Math.min(.05,(now-prev)/1000);prev=now
    const still=reduced.matches||canvas.dataset.pause==='yes'
    if(!still)t+=dt
    const damping=1-Math.exp(-11*dt)
    x+=(rx-x)*damping;y+=(ry-y)*damping
    const ring=!still&&canvas.closest('section')?.matches(':has(.call-btn:hover)')?Math.sin(t*29)*.042:0
    object.rotation.set(-.81+x+.065*Math.sin(t*1.17),-.13+y+.09*Math.sin(t*.84),-.396+.035*Math.sin(t*1.39)+ring,'ZYX')
    object.position.y=.095+.074*Math.sin(1.59*t)
    object.position.x=-.38
    renderer.render(scene,camera)
    if(!still||Math.abs(x-rx)+Math.abs(y-ry)>.0005)frame=requestAnimationFrame(render)
  }
  const request=()=>{if(!frame)frame=requestAnimationFrame(render)}
  const size=new ResizeObserver(()=>{
    const w=canvas.clientWidth,h=canvas.clientHeight;if(!w||!h)return
    const width=Math.max(7.4,w/h*4.42)
    camera.left=-width/2;camera.right=width/2;camera.top=width/2*h/w;camera.bottom=-camera.top
    camera.updateProjectionMatrix()
    renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2))
    renderer.setSize(w,h,false);request()
  })
  size.observe(canvas)
  const view=new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;request()})
  view.observe(canvas)
  function grab(e:PointerEvent){down=true;canvas.setPointerCapture(e.pointerId);lastX=e.clientX;lastY=e.clientY;request()}
  function move(e:PointerEvent){
    if(!down)return
    ry=Math.max(-.89,Math.min(.89,ry+(e.clientX-lastX)*.009))
    rx=Math.max(-1.9,Math.min(1.44,rx+(e.clientY-lastY)*.012))
    lastX=e.clientX;lastY=e.clientY;request()
  }
  function release(){down=false;rx=ry=0;request()}
  const watcher=new MutationObserver(request);watcher.observe(canvas,{attributes:true,attributeFilter:['data-pause']})
  reduced.addEventListener('change',request);document.addEventListener('visibilitychange',request)
  canvas.addEventListener('pointerdown',grab);canvas.addEventListener('pointermove',move);canvas.addEventListener('lostpointercapture',release)
  request()
  return ()=>{
    cancelAnimationFrame(frame);watcher.disconnect();size.disconnect();view.disconnect()
    reduced.removeEventListener('change',request);document.removeEventListener('visibilitychange',request)
    canvas.removeEventListener('pointerdown',grab);canvas.removeEventListener('pointermove',move);canvas.removeEventListener('lostpointercapture',release)
    scene.traverse(m=>{if(m instanceof T.Mesh){m.geometry.dispose();m.material.dispose()}})
    lights.dispose();renderer.dispose()
  }
}
