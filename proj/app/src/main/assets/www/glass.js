// LBX Liquid Glass 1.0 · CSS fallback + WebGL2 lens for an explicitly supplied background.
(() => {
  'use strict';
  const vertex = `#version 300 es
  out vec2 uv;
  void main(){
    vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    uv = vec2(p.x,1.0-p.y);
    gl_Position=vec4(p*2.0-1.0,0.,1.);
  }`;
  const fragment = `#version 300 es
  precision highp float;
  in vec2 uv;
  uniform sampler2D scene;
  uniform vec2 start, extent, frame;
  uniform float radius, rim, amount, spread, softness;
  out vec4 color;
  vec3 sampleAt(vec2 t, vec2 delta) {
    vec3 c=texture(scene,t).rgb;
    if (spread<=0.) return c;
    vec3 a=texture(scene,t+delta).rgb, b=texture(scene,t-delta).rgb;
    return vec3(mix(c.r,a.r,.78), c.g, mix(c.b,b.b,.78));
  }
  void main() {
    vec2 h=extent*.5, p=(uv-.5)*extent;
    vec2 q=abs(p)-h+radius;
    float inside=radius-length(max(q,0.))-min(0.,max(q.x,q.y));
    if(inside<0.) discard;
    vec2 side=q.x>q.y ? vec2(1.,0.) : vec2(0.,1.);
    vec2 edge=max(q.x,q.y)>0. ? normalize(max(q,0.)) : side;
    vec2 n=normalize(edge*sign(p)+0.42*p/max(h,vec2(1.))+vec2(.00001));
    float x=clamp(1.-inside/max(.1,rim),0.,1.);
    float power=1.-sqrt(max(0.,1.-x*x));
    vec2 bend=n*power*amount;
    vec2 t=(start+uv*extent-bend)/frame;
    vec2 delta=bend*spread*(.25+.75*abs(uv.x-uv.y))/frame;
    vec3 c=sampleAt(t,delta);
    if(softness>.01) {
      // Small fixed tap count, no per-frame readback.
      for(int i=1;i<=12;i++){
        float a=float(i)*2.39996;
        vec2 off=vec2(cos(a),sin(a))*sqrt(float(i)/12.)*softness/frame;
        c+=sampleAt(t+off,delta);
      }
      c/=13.;
    }
    c=mix(vec3(dot(c,vec3(.2126,.7152,.0722))),c,1.10);
    float light=dot(n,vec2(-.55,-.835));
    float glint=pow(abs(light),5.)*exp(-inside*.28);
    c+=glint*.54+power*(.08+.12*light);
    c*=1.-.13*exp(-abs(inside-5.)*.20)*max(-light,0.);
    color=vec4(c,1.);
  }`;
  function compile(gl, type, source) {
    const s=gl.createShader(type);
    gl.shaderSource(s,source); gl.compileShader(s);
    if (!gl.getShaderParameter(s,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s));
    return s;
  }
  function makeLens(el, src, onFailure) {
    const canvas=document.createElement('canvas');
    canvas.className='lg-optics'; canvas.setAttribute('aria-hidden','true');
    const gl=canvas.getContext('webgl2',{alpha:true,antialias:false,depth:false,powerPreference:'low-power'});
    if(!gl) throw Error('WebGL2 unavailable');
    const program=gl.createProgram();
    for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
      const shader=compile(gl,type,source); gl.attachShader(program,shader); gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const loc=Object.fromEntries('start extent frame radius rim amount spread softness'.split(' ').map(k=>[k,gl.getUniformLocation(program,k)]));
    const tex=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,tex);
    for(const t of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,t,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    canvas.addEventListener('webglcontextlost',onFailure);
    el.prepend(canvas);
    let revision=-1;
    return {
      draw(r,bg,opts,version) {
        if(r.width<1||r.height<1||!bg.width||!bg.height) return;
        const ratio=Math.min(1.6,devicePixelRatio||1,1200/Math.max(r.width,r.height));
        const w=Math.max(1,Math.round(r.width*ratio)),h=Math.max(1,Math.round(r.height*ratio));
        if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
        gl.viewport(0,0,w,h);
        if(revision!==version) {
          gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,src);
          revision=version;
        }
        const radius=Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius)||0,Math.min(r.width,r.height)/2);
        gl.uniform2f(loc.start,r.left-bg.left,r.top-bg.top);
        gl.uniform2f(loc.extent,r.width,r.height);
        gl.uniform2f(loc.frame,bg.width,bg.height);
        gl.uniform1f(loc.radius,radius);
        gl.uniform1f(loc.rim,Math.min(Number(el.dataset.lens)||16,Math.min(r.width,r.height)/2));
        gl.uniform1f(loc.amount,Math.min(Math.min(r.width,r.height)*.44,opts.amount*(Number(el.dataset.strength)||1)));
        gl.uniform1f(loc.softness,opts.blur*(Number(el.dataset.softness)||1));
        gl.uniform1f(loc.spread,opts.dispersion ? .12 : 0);
        gl.clear(gl.COLOR_BUFFER_BIT);gl.drawArrays(gl.TRIANGLES,0,3);
      },
      destroy(){
        canvas.removeEventListener('webglcontextlost',onFailure);
        gl.deleteTexture(tex);gl.deleteProgram(program);canvas.remove();
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    };
  }
  function mount(root,{source,mode='auto',amount=42,blur=3,dispersion=true,onMode=()=>{}}={}) {
    const opts={amount,blur,dispersion};
    const abort=new AbortController(), signal=abort.signal;
    const reduced=matchMedia('(prefers-reduced-motion: reduce)');
    const transparent=matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
    const lenses=new Map(),active=new Set();
    let version=0, raf=0, quality='',bad=false,disposed=false;
    function invalidate(changed=false) {
      if(disposed)return;
      if(changed)version++;
      if(!raf)raf=requestAnimationFrame(render);
    }
    function failed() {
      if(disposed)return;
      bad=true;choose(mode);
    }
    function choose(request) {
      mode=request;
      let next=mode==='auto'?(navigator.hardwareConcurrency<4?'standard':'ultra'):mode;
      if(!['ultra','standard','lite'].includes(next))next='standard';
      if(next==='ultra'&&(!source||bad))next='standard';
      if(next==='standard'&&!CSS.supports('backdrop-filter','blur(1px)')&&!CSS.supports('-webkit-backdrop-filter','blur(1px)'))next='lite';
      if(transparent.matches)next='lite';
      if(next!=='ultra'){
        for(const l of lenses.values())l.destroy();
        lenses.clear();
      }else{
        try{
          for(const el of [...root.querySelectorAll('[data-lens]')].slice(0,4)){
            if(!lenses.has(el))lenses.set(el,makeLens(el,source,failed));
          }
          if(!lenses.size)throw Error('no lens');
        }catch(e){failed();return;}
      }
      quality=next;root.dataset.glass=quality;onMode(quality);invalidate();
    }
    function render(now){
      raf=0;
      for(const s of active) {
        const dt=Math.min(.032,Math.max(.004,(now-s.last)/1000));s.last=now;
        s.v+=((s.to-s.x)*300-s.v*18)*dt;s.x+=s.v*dt;
        if(reduced.matches||Math.abs(s.x-s.to)+Math.abs(s.v)<.006){
          active.delete(s);s.v=0;s.x=reduced.matches?0:s.to;
        }
        s.el.style.setProperty('--lg-press',s.x.toFixed(4));
      }
      if(quality==='ultra'){
        try {
          const bg=source.getBoundingClientRect();
          for(const [el,l] of lenses)l.draw(el.getBoundingClientRect(),bg,opts,version);
        }catch(e){failed();}
      }
      if(active.size)invalidate();
    }
    const bound=new WeakSet(),tracked=new Set(),springs=[];
    function bindEl(el){
      if(bound.has(el)||el===root)return;
      bound.add(el);tracked.add(el);
      const spring={el,x:0,v:0,to:0,last:0};
      function press(to){
        if(to>0)el.dataset.pressing='1'; else delete el.dataset.pressing;
        spring.to=to;spring.last=performance.now();active.add(spring);invalidate();
      }
      function light(e){
        const r=el.getBoundingClientRect();
        const lx=e.clientX-r.left,ly=e.clientY-r.top;
        el.style.setProperty('--lg-px',lx.toFixed(1)+'px');
        el.style.setProperty('--lg-py',ly.toFixed(1)+'px');
        if(r.width>0&&r.height>0){
          el.style.setProperty('--lg-x',(lx/r.width*100).toFixed(2)+'%');
          el.style.setProperty('--lg-y',(ly/r.height*100).toFixed(2)+'%');
        }
      }
      el.addEventListener('pointermove',light,{signal});
      if(el.matches('button,[data-spring]')) {
        springs.push(press);
        el.addEventListener('pointerdown',e=>{if(e.button===0){light(e);press(1)}},{signal});
        for(const ev of ['pointerup','pointercancel','lostpointercapture','pointerleave'])
          el.addEventListener(ev,()=>press(0),{signal});
      }
    }
    function bindAll(){
      if(disposed)return;
      for(const el of root.querySelectorAll('[data-glass]'))bindEl(el);
    }
    window.addEventListener('blur',()=>{for(const p of springs)p(0)},{signal});
    bindAll();
    const obs=new ResizeObserver(()=>invalidate(true));obs.observe(root);
    if(source)obs.observe(source);
    window.addEventListener('scroll',()=>{if(lenses.size)invalidate()},{signal,capture:true,passive:true});
    transparent.addEventListener('change',()=>choose(mode),{signal});
    choose(mode);
    return {invalidate, refresh:bindAll, get quality(){return quality},
      update(patch){
        Object.assign(opts,patch);
        if('mode' in patch){bad=false;choose(patch.mode)}
        invalidate();
      },
      destroy(){
        disposed=true;abort.abort();obs.disconnect();cancelAnimationFrame(raf);
        for(const l of lenses.values())l.destroy();
        for(const el of tracked){
          delete el.dataset.pressing;
          for(const k of ['--lg-px','--lg-py','--lg-x','--lg-y','--lg-press'])el.style.removeProperty(k);
        }
        tracked.clear();lenses.clear();active.clear();delete root.dataset.glass;
      }
    };
  }
  window.LBXGlass={mount};
})();
