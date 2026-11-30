// Rift Water Lab 22.0 — validated native WebGPU inverse spectral FFT.
// Keep CPU initialization deterministic and finite; GPU performs dispersion,
// two radix-2 inverse FFT axes, and keeps its height field resident in storage.
// Separate GPU device from Three.js: readback currently supplies mesh/boat
// sampling, until native Three.js WebGPU buffer sharing is implemented.
export async function createGPUFFTOcean({resolution=64,domain=96,onError=()=>{},sharedDevice=null,evolvingSpectrum=false,smoothSnapshots=false,spectralFields=false}={}){
 if(!navigator.gpu)throw Error('WebGPU API unavailable');
 const n=resolution|0;
 if(![64,128].includes(n))throw Error('FFT grid must be 64 or 128');
 const ownsDevice=!sharedDevice;
 const adapter=ownsDevice?await navigator.gpu.requestAdapter({powerPreference:'high-performance'}):null;
 if(ownsDevice&&!adapter)throw Error('WebGPU compute adapter unavailable');
 const device=sharedDevice||await adapter.requestDevice();
 const cells=n*n,lanes=spectralFields?4:1,stride=lanes*2,bytes=cells*8*lanes,stages=Math.log2(n),tau=Math.PI*2;
 let rng=0x7b5d32e1;
 function random(){
  rng^=rng<<13;rng^=rng>>>17;rng^=rng<<5;
  return ((rng>>>0)+.5)/4294967296;
 }
 function gaussian(){
  const r=Math.sqrt(-2*Math.log(Math.max(1e-7,random())));
  const a=tau*random();return [r*Math.cos(a),r*Math.sin(a)];
 }
 const initial=new Float32Array(cells*2);
 let energy=0;
 for(let y=0;y<n;y++)for(let x=0;x<n;x++){
  const fx=x<=n/2?x:x-n,fy=y<=n/2?y:y-n;
  const kx=tau*fx/domain,kz=tau*fy/domain,k=Math.hypot(kx,kz);
  const i=(y*n+x)*2;
  if(k<.025||k>3){initial[i]=0;initial[i+1]=0;continue;}
  // Directional JONSWAP-shaped frequency density converted to a 2-D k spectrum.
  // The 96 m periodic tile resolves wind sea and secondary swell; the main
  // long-period swell remains in the shared analytic field.
  const omega=Math.sqrt(9.81*k),cg=9.81/(2*omega);
  const spectrum=(period,gamma,angle,spread)=>{
   const peak=tau/period,r=omega/peak,sigma=r<=1?.07:.09;
   const enhancement=Math.pow(gamma,Math.exp(-.5*((r-1)/sigma)**2));
   const density=Math.pow(r,-5)*Math.exp(-1.25*Math.pow(r,-4))*enhancement;
   // The inverse FFT uses +kx*x + omega*t; seed the opposite travel direction.
   const alignment=-(kx*Math.sin(angle)+kz*Math.cos(angle))/k;
   const directional=Math.pow(Math.max(0,(1+alignment)*.5),spread);
   return density*cg/k*directional;
  };
  const taper=Math.exp(-Math.pow(k/1.65,4));
  const amp=Math.sqrt(Math.max(0,.72*spectrum(5.8,3.3,.18,12)+.28*spectrum(4.3,1.7,1.12,6)))*taper;
  const [real,imag]=gaussian();
  initial[i]=real*amp;initial[i+1]=imag*amp;
  energy+=initial[i]*initial[i]+initial[i+1]*initial[i+1];
 }
 if(!Number.isFinite(energy)||energy<.001)throw Error('Invalid initial spectral energy');
 // Normalize modal energy to a modest ~0.18 m RMS before the lab's FFT gain.
 const targetEnergy=(.18*cells/48)**2/2;
 const gain=Math.sqrt(targetEnergy/energy);
 for(let i=0;i<initial.length;i++)initial[i]*=gain;
 energy=targetEnergy;
 const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const h0=device.createBuffer({size:cells*8,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
 const spectralA=device.createBuffer({size:cells*4,usage:storage});
 const spectralB=device.createBuffer({size:cells*4,usage:storage});
 const spectralCfg=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
 device.queue.writeBuffer(spectralA,0,new Float32Array(cells).fill(1));device.queue.writeBuffer(spectralB,0,new Float32Array(cells).fill(1));
 const a=device.createBuffer({size:bytes,usage:storage});
 const b=device.createBuffer({size:bytes,usage:storage});
 const staging=device.createBuffer({size:bytes,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
 const params=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
 device.queue.writeBuffer(h0,0,initial);
 const evolution=device.createShaderModule({code:`
const N:u32=${n}u;
const DOMAIN:f32=${domain}.0;
const TAU:f32=6.283185307179586;
struct Params { time:f32, strength:f32, _pad0:f32, _pad1:f32 };
@group(0) @binding(0) var<storage,read> seed:array<vec2f>;
@group(0) @binding(1) var<storage,read_write> field:array<vec2f>;
@group(0) @binding(2) var<uniform> p:Params;
@group(0) @binding(3) var<storage,read> spectral:array<f32>;
fn complexMul(a:vec2f,b:vec2f)->vec2f{
 return vec2f(a.x*b.x-a.y*b.y,a.x*b.y+a.y*b.x);
}
fn reversed(v:u32)->u32{
 var x=v;var r=0u;
 for(var j=0u;j<${stages}u;j=j+1u){r=(r<<1u)|(x&1u);x=x>>1u;}
 return r;
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u){
 let x=id.x;let y=id.y;
 if(x>=N||y>=N){return;}
 let fx=select(i32(x),i32(x)-i32(N),x>N/2u);
 let fy=select(i32(y),i32(y)-i32(N),y>N/2u);
 let k=vec2f(f32(fx),f32(fy))*(TAU/DOMAIN);
 let w=sqrt(9.81*length(k)*tanh(length(k)*60.0));
 let angle=w*p.time;
 let plus=vec2f(cos(angle),sin(angle));
 let minus=vec2f(cos(angle),-sin(angle));
 let index=y*N+x;let mirror=((N-y)%N)*N+((N-x)%N);
 let h=seed[index]*sqrt(max(0.,spectral[index]));
 let opposite=seed[mirror]*sqrt(max(0.,spectral[mirror]));
 let conjugate=vec2f(opposite.x,-opposite.y);
 let value=complexMul(h,plus)+complexMul(conjugate,minus);
 // Normalize in spatial domain after the two inverse transforms.
 // Fixed amplitude is calibrated in meters and clamped only at readback.
 let dst=(reversed(y)*N+reversed(x))*${lanes}u;
 field[dst]=value*p.strength;
 ${spectralFields?`// Hermitian quadrature displacement and analytical time derivative.
 let first=complexMul(h,plus);let second=complexMul(conjugate,minus);
 let diff=(first-second)*w;let vy=vec2f(-diff.y,diff.x);
 let unit=k/max(length(k),.00001);
 // +i k/|k| with this inverse-FFT sign compresses crests.
 let q=vec2f(-value.y,value.x);let qv=vec2f(-vy.y,vy.x);
 let ax=select(unit.x,0.,x==N/2u);let az=select(unit.y,0.,y==N/2u);
 let dx=q*ax;let dz=q*az;let vx=qv*ax;let vz=qv*az;
 field[dst+1u]=(dx+vec2f(-dz.y,dz.x))*p.strength;
 field[dst+2u]=(vx+vec2f(-vz.y,vz.x))*p.strength;
 field[dst+3u]=vy*p.strength;`:''}
}`});
 const butterfly=device.createShaderModule({code:`
const N:u32=${n}u;
const TAU:f32=6.283185307179586;
struct Step { half:u32, axis:u32, _pad0:u32, _pad1:u32 };
@group(0) @binding(0) var<storage,read> sourceField:array<vec2f>;
@group(0) @binding(1) var<storage,read_write> targetField:array<vec2f>;
@group(0) @binding(2) var<uniform> step:Step;
fn cmul(a:vec2f,b:vec2f)->vec2f {
 return vec2f(a.x*b.x-a.y*b.y,a.x*b.y+a.y*b.x);
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u){
 let x=id.x;let y=id.y;
 if(x>=N||y>=N){return;}
 let j=select(x,y,step.axis==1u);
 let width=step.half*2u;
 let offset=j%width;
 let k=offset%step.half;
 let start=(j/width)*width;
 let index0=start+k;
 let index1=index0+step.half;
 var ia:u32;var ib:u32;
 if(step.axis==0u){ia=y*N+index0;ib=y*N+index1;}
 else{ia=index0*N+x;ib=index1*N+x;}
 let phase=TAU*f32(k)/f32(width);
 let twiddle=vec2f(cos(phase),sin(phase));
 for(var lane=0u;lane<${lanes}u;lane=lane+1u){
  let a=sourceField[ia*${lanes}u+lane];let b=sourceField[ib*${lanes}u+lane];
  let rotating=cmul(b,twiddle);
  targetField[(y*N+x)*${lanes}u+lane]=select(a+rotating,a-rotating,offset>=step.half);
 }
}`});
 for(const [name,shader]of [['evolution',evolution],['butterfly',butterfly]]){
  const info=await shader.getCompilationInfo();
  const errors=info.messages.filter(m=>m.type==='error');
  if(errors.length)throw Error(name+': '+errors.map(m=>m.message).join('; ').slice(0,350));
 }
 const evolutionPipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module:evolution,entryPoint:'main'}});
 const butterflyPipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module:butterfly,entryPoint:'main'}});
 const initGroups=[spectralA,spectralB].map(buffer=>device.createBindGroup({layout:evolutionPipeline.getBindGroupLayout(0),entries:[
  {binding:0,resource:{buffer:h0}},{binding:1,resource:{buffer:a}},
  {binding:2,resource:{buffer:params}},{binding:3,resource:{buffer}}
 ]}));
 // Evolve bounded modal energy envelopes with a conservative nearest-neighbor
 // exchange in spectral space. This is a reduced-order closure, not a quartet solver.
 let spectralPipeline=null,spectralGroups=[],spectralIndex=0,spectralUpdates=0;
 if(evolvingSpectrum){
  const module=device.createShaderModule({code:`
const N:u32=${n}u;
struct Config {dt:f32,wind:f32,breaking:f32,time:f32};
@group(0) @binding(0) var<storage,read> old:array<f32>;
@group(0) @binding(1) var<storage,read_write> next:array<f32>;
@group(0) @binding(2) var<uniform> cfg:Config;
@group(0) @binding(3) var<storage,read> seed:array<vec2f>;
fn idx(x:u32,y:u32)->u32{return (y%N)*N+(x%N);}
fn exchange(i:u32,j:u32)->f32{
 let ei=dot(seed[i],seed[i]);let ej=dot(seed[j],seed[j]);
 return min(ei,ej)*(old[j]-old[i])/max(ei,.000001);
}
@compute @workgroup_size(8,8) fn evolve(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=N||id.y>=N){return;}
 let x=id.x;let y=id.y;let i=idx(x,y);
 let fx=select(i32(x),i32(x)-i32(N),x>N/2u);
 let fy=select(i32(y),i32(y)-i32(N),y>N/2u);
 let k=vec2f(f32(fx),f32(fy))*(6.2831853/${domain}.0);
 let mag=length(k);
 let windAlign=max(0.,dot(k/max(.001,mag),vec2f(-.179,-.984)));
 let input=cfg.wind*windAlign*windAlign*smoothstep(.15,.8,mag)*(1.-smoothstep(1.8,3.,mag));
 let transfer=(exchange(i,idx(x+1u,y))+exchange(i,idx(x+N-1u,y))+exchange(i,idx(x,y+1u))+exchange(i,idx(x,y+N-1u)))*.10;
 let loss=cfg.breaking*smoothstep(.25,1.4,mag)*old[i]*old[i]*.16;
 let relax=(1.-old[i])*.065;
 next[i]=clamp(old[i]+cfg.dt*(input*.18+transfer-loss+relax),.35,2.2);
}`});
  const info=await module.getCompilationInfo();if(info.messages.some(m=>m.type==='error'))throw Error('Spectral energy shader: '+info.messages.filter(m=>m.type==='error').map(m=>m.message).join('; '));
  spectralPipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'evolve'}});
  spectralGroups=[[spectralA,spectralB],[spectralB,spectralA]].map(([a,b])=>device.createBindGroup({layout:spectralPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:a}},{binding:1,resource:{buffer:b}},{binding:2,resource:{buffer:spectralCfg}},{binding:3,resource:{buffer:h0}}]}));
 }
 let src=a,dst=b,passes=[],uniforms=[];
 for(let axis=0;axis<2;axis++)for(let j=0;j<stages;j++){
  const cfg=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
  device.queue.writeBuffer(cfg,0,new Uint32Array([1<<j,axis,0,0]));
  uniforms.push(cfg);
  passes.push(device.createBindGroup({layout:butterflyPipeline.getBindGroupLayout(0),entries:[
   {binding:0,resource:{buffer:src}},{binding:1,resource:{buffer:dst}},
   {binding:2,resource:{buffer:cfg}}
  ]}));
  [src,dst]=[dst,src];
 }
 let latest=null,busy=false,disposed=false,frameCount=0,failures=0,rms=0,
  peak=0,imaginaryLeak=0,verifiedFrames=0,lastRequest=-100;
 device.lost.then(info=>{
  if(!disposed){disposed=true;onError('GPU compute device lost: '+info.message);}
 }).catch(()=>{});

 // Shared interpolated display field, advanced once per simulation frame.
 let display=null,displayStart=null,displayTarget=null,displayFrame=-1,displayTime=0,displayDuration=.10;
 function advanceDisplay(t){
  if(!smoothSnapshots||!latest||!Number.isFinite(t))return;
  if(!display){display=latest.slice();displayStart=display.slice();displayTarget=latest;displayFrame=frameCount;displayTime=t;return;}
  const alpha=Math.max(0,Math.min(1,(t-displayTime)/displayDuration));
  for(let i=0;i<display.length;i++)display[i]=displayStart[i]+(displayTarget[i]-displayStart[i])*alpha;
  if(displayFrame!==frameCount){
   displayStart.set(display);displayTarget=latest;displayFrame=frameCount;
   displayDuration=Math.max(.065,Math.min(.18,t-displayTime));displayTime=t;
  }
 }
 function packDisplay(p){
  if(!smoothSnapshots||!display||!latest||p.length!==cells*4)return false;
  for(let i=0;i<cells;i++){const h=Math.max(-12,Math.min(12,display[i*stride]/cells)),v=Math.round((h+12)/24*65535),q=i*4;p[q]=v>>8;p[q+1]=v&255;p[q+2]=spectralFields?Math.round(Math.max(0,Math.min(255,128+display[i*stride+2]/cells*63))):128;p[q+3]=spectralFields?Math.round(Math.max(0,Math.min(255,128+display[i*stride+3]/cells*63))):128;}
  return true;
 }
 let renderTarget=null,packPipeline=null,packBuffer=null,packGroup=null,renderFrames=0,renderFault='',renderPending=false;
 async function attachRenderTexture(texture){
  if(spectralFields||disposed||!texture||texture.format!=='rgba8unorm'||texture.width!==n||texture.height!==n||!(texture.usage&GPUTextureUsage.COPY_DST))return false;
  if(renderTarget===texture&&packPipeline)return true;
  if(renderPending)return false;renderPending=true;
  try{
   if(!packPipeline){
    const module=device.createShaderModule({code:`
@group(0) @binding(0) var<storage,read> field:array<vec2f>;
@group(0) @binding(1) var<storage,read_write> pixels:array<u32>;
@compute @workgroup_size(64) fn pack(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if(i>=${cells}u){return;}
 let h=clamp(field[i].x/f32(${cells}u),-12.,12.);
 let v=u32(round((h+12.)/24.*65535.));
 pixels[i]=(v>>8u)|((v&255u)<<8u)|0xff000000u;
}`});
    const info=await module.getCompilationInfo();if(info.messages.some(m=>m.type==='error'))throw Error('FFT texture pack shader compilation');
    packPipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'pack'}});
    if(disposed)return false;
    packBuffer=device.createBuffer({size:cells*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    packGroup=device.createBindGroup({layout:packPipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:src}},{binding:1,resource:{buffer:packBuffer}}]});
   }
   renderTarget=texture;renderFrames=0;return true;
  }catch(e){renderFault=String(e?.message||e);return false;}finally{renderPending=false;}
 }
 function detachRenderTexture(texture){if(!texture||renderTarget===texture){renderTarget=null;renderFrames=0;}}
 function publishRenderTexture(){
  if(!renderTarget||!packPipeline||renderFault)return;
  let scoped=false;
  try{
   device.pushErrorScope('validation');scoped=true;
   const enc=device.createCommandEncoder(),pass=enc.beginComputePass();pass.setPipeline(packPipeline);pass.setBindGroup(0,packGroup);pass.dispatchWorkgroups(Math.ceil(cells/64));pass.end();
   enc.copyBufferToTexture({buffer:packBuffer,bytesPerRow:n*4,rowsPerImage:n},{texture:renderTarget},{width:n,height:n,depthOrArrayLayers:1});
   device.queue.submit([enc.finish()]);const target=renderTarget;
   const validation=device.popErrorScope();scoped=false;
   validation.then(err=>{if(err){renderFault=err.message;renderFrames=0;}else if(renderTarget===target&&!disposed)renderFrames++;}).catch(e=>{renderFault=String(e);renderFrames=0;});
  }catch(e){if(scoped)device.popErrorScope().catch(()=>{});renderFault=String(e);renderFrames=0;}
 }

 function request(t,{power=1,wind=1,breaking=.3}={}){
  if(disposed||busy||t-lastRequest<.065)return;
  const dt=Math.max(0,Math.min(.25,t-lastRequest));busy=true;lastRequest=t;
  try{
   // Spatial IFFT yields N² times the inverse DFT; normalize in CPU
   // readback, allowing the spectral seed to retain its natural scale.
   device.queue.writeBuffer(params,0,new Float32Array([t,Math.max(0,Math.min(5,power))*48,0,0]));
   const encoder=device.createCommandEncoder();
   let pass;
   if(spectralPipeline){device.queue.writeBuffer(spectralCfg,0,new Float32Array([dt,Math.max(0,Math.min(2,wind)),Math.max(0,Math.min(2,breaking)),t]));pass=encoder.beginComputePass();pass.setPipeline(spectralPipeline);pass.setBindGroup(0,spectralGroups[spectralIndex]);pass.dispatchWorkgroups(n/8,n/8);pass.end();spectralIndex=1-spectralIndex;spectralUpdates++;}
   pass=encoder.beginComputePass();
   pass.setPipeline(evolutionPipeline);pass.setBindGroup(0,initGroups[spectralIndex]);
   pass.dispatchWorkgroups(n/8,n/8);pass.end();
   for(const bg of passes){
    pass=encoder.beginComputePass();pass.setPipeline(butterflyPipeline);
    pass.setBindGroup(0,bg);pass.dispatchWorkgroups(n/8,n/8);pass.end();
   }
   encoder.copyBufferToBuffer(src,0,staging,0,bytes);
   device.queue.submit([encoder.finish()]);
   staging.mapAsync(GPUMapMode.READ).then(()=>{
    if(disposed){staging.unmap();staging.destroy();return;}
    const candidate=new Float32Array(staging.getMappedRange()).slice();
    staging.unmap();
    let squares=0,imagSquares=0,nextPeak=0,finite=true;
    for(let i=0;i<candidate.length;i+=stride){
     const re=candidate[i]/cells,im=candidate[i+1]/cells;
     if(!Number.isFinite(re)||!Number.isFinite(im)){finite=false;break;}
     if(spectralFields){for(let j=2;j<stride;j++)if(!Number.isFinite(candidate[i+j])||Math.abs(candidate[i+j]/cells)>24){finite=false;break;}}
     squares+=re*re;imagSquares+=im*im;
     nextPeak=Math.max(nextPeak,Math.abs(re));
    }
    const nextRms=Math.sqrt(squares/cells),nextLeak=Math.sqrt(imagSquares/cells);
    if(!finite||!Number.isFinite(nextRms)||nextPeak>12||nextLeak>Math.max(.01,nextRms*.04)){
     failures++;verifiedFrames=0;latest=null;rms=0;busy=false;
     if(failures<=2)onError('FFT validation failed: '+(!finite?'nonfinite field':nextLeak>Math.max(.01,nextRms*.04)?'conjugate symmetry':'excess height'));
     return;
    }
    latest=candidate;rms=nextRms;peak=nextPeak;imaginaryLeak=nextLeak;
    frameCount++;verifiedFrames++;publishRenderTexture();busy=false;
   }).catch(error=>{busy=false;failures++;if(failures<=2)onError(String(error));});
  }catch(error){busy=false;failures++;if(failures<=2)onError(String(error));}
 }
 function sampleChannel(x,z,channel=0){
  if(!latest||!Number.isFinite(x)||!Number.isFinite(z))return 0;
  const u=((x/domain)%1+1)%1*n,v=((z/domain)%1+1)%1*n;
  const ix=Math.floor(u),iy=Math.floor(v),tx=u-ix,ty=v-iy;
  const field=smoothSnapshots&&display?display:latest;
  const a=field[(iy*n+ix)*stride+channel],b=field[(iy*n+(ix+1)%n)*stride+channel];
  const c=field[(((iy+1)%n)*n+ix)*stride+channel];
  const d=field[(((iy+1)%n)*n+(ix+1)%n)*stride+channel];
  const result=((a+(b-a)*tx)*(1-ty)+(c+(d-c)*tx)*ty)/cells;
  return Number.isFinite(result)?Math.max(-12,Math.min(12,result)):0;
 }
 function sample(x,z){return sampleChannel(x,z,0);}
 function sampleMotion(x,z,out={}){out.dx=spectralFields?sampleChannel(x,z,2):0;out.dz=spectralFields?sampleChannel(x,z,3):0;out.vx=spectralFields?sampleChannel(x,z,4):0;out.vz=spectralFields?sampleChannel(x,z,5):0;out.vy=spectralFields?sampleChannel(x,z,6):0;return out;}
 function dispose(){
  disposed=true;renderTarget=null;packBuffer?.destroy();h0.destroy();a.destroy();b.destroy();params.destroy();spectralA.destroy();spectralB.destroy();spectralCfg.destroy();
  for(const uniform of uniforms)uniform.destroy();
  if(!busy)staging.destroy();if(ownsDevice)device.destroy();
 }
 return {request,sample,sampleChannel,sampleMotion,spectralFields,advanceDisplay,packDisplay,smoothSnapshots,dispose,device,shared:!ownsDevice,attachRenderTexture,detachRenderTexture,get renderFrames(){return renderFrames;},get renderFault(){return renderFault;} ,get ready(){return latest!==null&&verifiedFrames>=3;},
  get validationFrames(){return verifiedFrames;},get rms(){return rms;},
  get peak(){return peak;},get imaginaryLeak(){return imaginaryLeak;},
  get frameCount(){return frameCount;},get failures(){return failures;},
  get spectralUpdates(){return spectralUpdates;},size:n,domain,initialEnergy:energy};
}
