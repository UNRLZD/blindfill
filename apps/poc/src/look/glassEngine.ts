/**
 * Draws the picture behind the page in the app's dots, and the liquid glass under each card: the picture (or, without
 * one, a soft studio light) is blurred once per window size, and every pane shows its own part of it, bent and lit at
 * the rim. Nothing runs between changes: a pane is drawn again only when it moves or changes
 * size. One hidden WebGL canvas draws them all and each pane keeps a plain copy, so live figures never cause a drawing.
 */
const HEAD = "precision highp float;\n";
const VERTEX = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";
/** keeps a colour but lowers its light, so text over it can always be read */
const CAP = `vec3 cap(vec3 c,float top){float l=dot(c,vec3(.299,.587,.114));return c*(top*(1.-exp(-l/top))/max(l,1e-4));}\n`;
const STUDIO = `${HEAD}uniform vec2 view;
void main(){
  vec2 q=gl_FragCoord.xy/view;
  float a=exp(-pow(length((q-vec2(.16,1.08))*vec2(.95,1.25)),2.)*2.2);
  float b=exp(-pow(length((q-vec2(.98,-.06))*vec2(1.15,1.3)),2.)*3.2);
  gl_FragColor=vec4(vec3(.90,.94,1.)*.34*a+vec3(.86,.90,1.)*.20*b,1.);
}`;
/** the picture as light for the dots: each takes what lies in its square, a star or a thin line included */
const PICTURE = `${HEAD}uniform sampler2D pic;uniform vec2 grid;uniform vec2 full;
void main(){
  vec2 k=grid/full;float s=max(k.x,k.y);vec3 m=vec3(0.),t=vec3(0.);
  for(int a=0;a<4;a++)for(int b=0;b<4;b++){
    vec2 u=(gl_FragCoord.xy+(vec2(a,b)-1.5)*.25-grid*.5)/(full*s)+.5;
    vec3 c=texture2D(pic,vec2(u.x,1.-u.y)).rgb;m+=c/16.;t=max(t,c);}
  m=mix(m,t,.3);m*=1.15*pow(max(m.r,max(m.g,m.b)),.62);
  gl_FragColor=vec4(min(m,1.),1.);
}`;
const DOTTED = `${HEAD}uniform sampler2D light;uniform vec2 grid;uniform float cell;
void main(){
  vec2 u=gl_FragCoord.xy/cell;vec2 i=min(floor(u),grid-1.);
  vec3 v=texture2D(light,(i+.5)/grid).rgb;
  float l=max(v.r,max(v.g,v.b));
  float r=mix(.20,.56,pow(l,.6));
  float a=smoothstep(r+.6/cell,r-.6/cell,length(fract(u)-.5))*smoothstep(.004,.03,l)*(.10+.90*pow(l,.52));
  gl_FragColor=vec4(v/max(l,1e-3)*a+v*.35,1.);
}`;
/** the page's own copy: held down, and more so under the two bars, whose words sit right on it */
const WALL = `${HEAD}${CAP}uniform sampler2D scene;uniform vec2 view;uniform float bar;uniform float strip;uniform float top;
void main(){
  float y=gl_FragCoord.y;
  float edge=max(smoothstep(bar*1.7,bar*.6,view.y-y),smoothstep(strip*1.8,strip*.7,y));
  gl_FragColor=vec4(cap(texture2D(scene,gl_FragCoord.xy/view).rgb,mix(top,.12,edge)),1.);
}`;
const SHRINK = `${HEAD}uniform sampler2D from;uniform vec2 size;uniform vec2 px;uniform float k;
void main(){vec3 c=vec3(0.);
  for(int a=0;a<4;a++)for(int b=0;b<4;b++)c+=texture2D(from,gl_FragCoord.xy/size+(vec2(a,b)-1.5)*k*.25*px).rgb;
  gl_FragColor=vec4(c/16.,1.);
}`;
const BLUR = `${HEAD}uniform sampler2D from;uniform vec2 size;uniform vec2 dir;uniform float sigma;
void main(){vec3 c=vec3(0.);float n=0.;
  for(int i=-26;i<=26;i++){float f=float(i);float g=exp(-f*f/(2.*sigma*sigma));
    c+=texture2D(from,(gl_FragCoord.xy+dir*f)/size).rgb*g;n+=g;}
  gl_FragColor=vec4(c/n,1.);
}`;
const PANE = `${HEAD}${CAP}uniform sampler2D sharp;uniform sampler2D soft;
uniform vec2 view;uniform vec2 at;uniform vec2 size;uniform float dpr;uniform float radius;uniform float tint;uniform vec3 base;
float box(vec2 p){vec2 q=abs(p)-size*.5+radius;return min(max(q.x,q.y),0.)+length(max(q,0.))-radius;}
vec2 uv(vec2 p){vec2 v=(at+p)/view;return vec2(v.x,1.-v.y);}
float h2(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
void main(){
  vec2 p=vec2(gl_FragCoord.x,size.y-gl_FragCoord.y);vec2 c=p-size*.5;
  float d=-box(c);
  vec2 n=vec2(box(c+vec2(.5,0.))-box(c-vec2(.5,0.)),box(c+vec2(0.,.5))-box(c-vec2(0.,.5)));
  n/=max(length(n),1e-3);
  float e=clamp(1.-d/(15.*dpr),0.,1.);
  float bend=1.-sqrt(max(0.,1.-e*e));
  vec2 off=-n*bend*46.*dpr;
  float see=e*e*(1.-tint)*.75;
  vec3 a=vec3(texture2D(soft,uv(p+off*.88)).r,texture2D(soft,uv(p+off)).g,texture2D(soft,uv(p+off*1.12)).b);
  vec3 b=vec3(texture2D(sharp,uv(p+off*.88)).r,texture2D(sharp,uv(p+off)).g,texture2D(sharp,uv(p+off*1.12)).b);
  vec3 g=mix(a,b,see);
  float l=dot(g,vec3(.299,.587,.114));
  g=max(mix(vec3(l),g,1.35),0.);
  g=cap(g,mix(.205,.12,tint)+.16*see);
  g=mix(g,base,.16+.72*tint);
  g+=.018*(1.-tint);
  vec2 sun=vec2(-.55,-.835);
  float lit=max(dot(n,sun),0.),back=max(dot(n,-sun),0.);
  float line=smoothstep(1.7*dpr,.2*dpr,d);
  float hold=mix(1.,.55,tint);
  g+=line*(.075+.34*lit*lit+.13*back*back*back)*hold;
  g+=e*e*e*(.05*lit+.02)*hold;
  g+=(h2(gl_FragCoord.xy+at)-.5)*.010;
  float cover=smoothstep(-.5,.5,d);
  gl_FragColor=vec4(clamp(g,0.,1.)*cover,cover);
}`;

/** a pane is never drawn bigger than this; past it, it is drawn coarser */
const MOST = 4096;
/** the blurred copy: one pixel for so many CSS px */
const SMALL = 4;
/** how milky the glass is, and what it is tinted with */
const TINT = 0.25;
const BASE = [18 / 255, 19 / 255, 21 / 255];
/** a dot's square, and the two bars, in CSS px; and the most light a dot may have */
const CELL = 4;
const BAR = 56;
const STRIP = 38;
const TOP = 0.42;

interface Target {
  tex: WebGLTexture;
  buf: WebGLFramebuffer;
  w: number;
  h: number;
}

function program(gl: WebGLRenderingContext, fragment: string): WebGLProgram {
  const p = gl.createProgram() as WebGLProgram;
  for (const [type, src] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const sh = gl.createShader(type) as WebGLShader;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    gl.attachShader(p, sh);
  }
  gl.bindAttribLocation(p, 0, "a");
  gl.linkProgram(p);
  return p;
}

export class GlassEngine {
  private readonly canvas = document.createElement("canvas");
  private readonly gl: WebGLRenderingContext;
  private readonly made = new Map<
    string,
    { p: WebGLProgram; at: Map<string, WebGLUniformLocation | null> }
  >();
  private readonly targets = new Map<string, Target>();
  private readonly panes = new Map<HTMLCanvasElement, string>();
  private readonly watch = new ResizeObserver(() => this.draw());
  private frame = 0;
  private sceneKey = "";
  private version = 0;
  private pic: { tex: WebGLTexture; full: number[] } | null = null;
  /** where the page shows the picture itself */
  wall: HTMLCanvasElement | null = null;
  /** the browser took the drawing away: the page goes back to solid cards */
  onLost: () => void = () => {};

  static make(): GlassEngine | null {
    try {
      return new GlassEngine();
    } catch {
      return null;
    }
  }
  private constructor() {
    const gl = this.canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true });
    if (!gl) throw new Error("no WebGL");
    this.gl = gl;
    this.canvas.addEventListener("webglcontextlost", () => this.onLost());
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    window.addEventListener("resize", this.soon);
    document.addEventListener("scroll", this.scrolled, { capture: true, passive: true });
  }
  stop(): void {
    cancelAnimationFrame(this.frame);
    window.removeEventListener("resize", this.soon);
    document.removeEventListener("scroll", this.scrolled, { capture: true });
    this.watch.disconnect();
    this.onLost = () => {};
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  add(pane: HTMLCanvasElement): () => void {
    this.panes.set(pane, "");
    this.watch.observe(pane);
    this.soon();
    return () => {
      this.panes.delete(pane);
      this.watch.unobserve(pane);
      // a card that went away may have let its neighbours move
      this.soon();
    };
  }
  /** the picture behind the page, on it when this returns */
  picture(of: ImageBitmap): void {
    const gl = this.gl;
    if (this.pic) gl.deleteTexture(this.pic.tex);
    this.pic = { tex: this.texture(), full: [of.width, of.height] };
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, of);
    this.sceneKey = "";
    this.draw();
  }
  /** lists scroll inside a pane, not with one in them: then no pane moved */
  private readonly scrolled = (e: Event): void => {
    const by = e.target as Node;
    for (const pane of this.panes.keys())
      if (by.contains(pane)) {
        this.soon();
        return;
      }
  };
  readonly soon = (): void => {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  };

  private draw(): void {
    if (this.gl.isContextLost()) return;
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.round(vw * dpr);
    const h = Math.round(vh * dpr);
    const sceneKey = `${w} ${h}`;
    if (sceneKey !== this.sceneKey) {
      this.sceneKey = sceneKey;
      this.version++;
      const sw = Math.ceil(vw / SMALL);
      const sh = Math.ceil(vh / SMALL);
      const sigma = (9 + 19 * TINT) / SMALL;
      const scene = this.target("scene", w, h);
      const a = this.target("soft-a", sw, sh);
      const b = this.target("soft-b", sw, sh);
      const size = [sw, sh];
      if (this.pic && this.wall) {
        const cell = Math.round(CELL * dpr);
        const grid = [Math.ceil(w / cell), Math.ceil(h / cell)];
        const light = this.target("light", grid[0]!, grid[1]!);
        this.use(PICTURE, light, light.w, light.h, { pic: this.pic.tex, grid, full: this.pic.full });
        this.use(DOTTED, scene, w, h, { light: light.tex, grid, cell });
        this.size(w, h);
        this.use(WALL, null, w, h, { scene: scene.tex, view: [w, h], bar: BAR * dpr, strip: STRIP * dpr, top: TOP });
        this.copy(this.wall, w, h);
      } else this.use(STUDIO, scene, w, h, { view: [w, h] });
      this.use(SHRINK, a, sw, sh, { from: scene.tex, size, px: [1 / w, 1 / h], k: SMALL * dpr });
      this.use(BLUR, b, sw, sh, { from: a.tex, size, dir: [1, 0], sigma });
      this.use(BLUR, a, sw, sh, { from: b.tex, size, dir: [0, 1], sigma });
    }
    const scene = this.targets.get("scene") as Target;
    const soft = this.targets.get("soft-a") as Target;

    for (const [pane, was] of this.panes) {
      const r = pane.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > vh) continue;
      const d = dpr * Math.min(1, MOST / (Math.max(r.width, r.height) * dpr));
      const pw = Math.round(r.width * d);
      const ph = Math.round(r.height * d);
      const now = `${this.version} ${r.left} ${r.top} ${pw} ${ph}`;
      if (now === was) continue;
      this.panes.set(pane, now);
      const corner = Number.parseFloat(getComputedStyle(pane).borderTopLeftRadius);
      this.size(pw, ph);
      this.use(PANE, null, pw, ph, {
        sharp: scene.tex,
        soft: soft.tex,
        view: [vw * d, vh * d],
        at: [r.left * d, r.top * d],
        size: [pw, ph],
        dpr: d,
        radius: Math.min(pw / 2, ph / 2, corner * d * (r.width / pane.offsetWidth)),
        tint: TINT,
        base: BASE,
      });
      this.copy(pane, pw, ph);
    }
  }

  private size(w: number, h: number): void {
    if (this.canvas.width < w) this.canvas.width = w;
    if (this.canvas.height < h) this.canvas.height = h;
  }
  private copy(to: HTMLCanvasElement, w: number, h: number): void {
    if (to.width !== w) to.width = w;
    if (to.height !== h) to.height = h;
    const ctx = to.getContext("2d");
    if (!ctx) return;
    ctx.globalCompositeOperation = "copy";
    ctx.drawImage(this.canvas, 0, this.canvas.height - h, w, h, 0, 0, w, h);
  }
  private use(
    code: string,
    to: Target | null,
    w: number,
    h: number,
    values: Record<string, WebGLTexture | number | number[]>,
  ): void {
    const gl = this.gl;
    let made = this.made.get(code);
    if (!made) {
      made = { p: program(gl, code), at: new Map() };
      this.made.set(code, made);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, to?.buf ?? null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(made.p);
    let unit = 0;
    for (const [name, v] of Object.entries(values)) {
      let at = made.at.get(name);
      if (at === undefined) {
        at = gl.getUniformLocation(made.p, name);
        made.at.set(name, at);
      }
      if (typeof v === "number") gl.uniform1f(at, v);
      else if (!Array.isArray(v)) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, v);
        gl.uniform1i(at, unit++);
      } else if (v.length === 2) gl.uniform2fv(at, v);
      else gl.uniform3fv(at, v);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  private texture(): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture() as WebGLTexture;
    gl.bindTexture(gl.TEXTURE_2D, t);
    const f = gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  private target(name: string, w: number, h: number): Target {
    const gl = this.gl;
    let t = this.targets.get(name);
    if (!t) {
      t = {
        tex: this.texture(),
        buf: gl.createFramebuffer() as WebGLFramebuffer,
        w: 0,
        h: 0,
      };
      this.targets.set(name, t);
    }
    if (t.w !== w || t.h !== h) {
      t.w = w;
      t.h = h;
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.buf);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
    }
    return t;
  }
}
