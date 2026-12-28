/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`plugins/film/lib/host.mjs` & `plugins/film/lib/rate.mjs`).
 * Browser-safe deterministic prelude scripts (zero `node:*` imports) shared by both
 * headless Playwright capture (`host.ts`) and browser preview iframes (`preview-protocol.ts`).
 */

const currentPlatform = (): string =>
  typeof process !== 'undefined' && typeof process.platform === 'string' ? process.platform : '';

/** Move an exact media seek just inside its frame. */
export const SEEK_NUDGE_SECONDS = currentPlatform() === 'darwin' ? 1e-6 : 0.001;

/**
 * Media seeks that land inside the frame they name so `video.currentTime = t` at a frame boundary
 * does not show the previous frame.
 */
export const SEEK_INSIDE_FRAME = `(()=>{const d=typeof HTMLMediaElement!=='undefined'&&Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'currentTime');if(!d||!d.set||d.set.__film)return;const set=function(v){d.set.call(this,Number(v)+${SEEK_NUDGE_SECONDS})};set.__film=true;Object.defineProperty(HTMLMediaElement.prototype,'currentTime',{configurable:true,enumerable:true,get(){return d.get.call(this)},set})})();`;

/**
 * Deterministic film clock virtualizing `performance.now()`, `Date`, `requestAnimationFrame`,
 * `Math.random()`, and CSS/Web Animations (`document.getAnimations()`), plus `filmHost.progress()`.
 */
export const FILM_CLOCK = `(()=>{const H=window.filmHost;if(!H||H.time)return;const P=performance,now=P.now.bind(P),D=Date,raf=window.requestAnimationFrame.bind(window),EPOCH=D.UTC(2026,0,1);let v=null,seed=0x2545f491,said=0;H.now=now;P.now=()=>v==null?now():v;let firstCalendarRead;function calendarTime(){if(v!=null)return EPOCH+v;const elapsed=now();firstCalendarRead??=elapsed;return EPOCH+Math.floor(elapsed-firstCalendarRead);}function FilmDate(...a){const d=a.length?new D(...a):new D(calendarTime());return new.target?d:d.toString()}FilmDate.prototype=D.prototype;FilmDate.now=calendarTime;FilmDate.parse=D.parse;FilmDate.UTC=D.UTC;window.Date=FilmDate;window.requestAnimationFrame=(cb)=>{if(H.reuseWakeFrame&&parent!==window)H.frameRequested=true;return raf((ts)=>cb(v==null?ts:v))};Math.random=()=>{seed=seed+0x6d2b79f5|0;let x=Math.imul(seed^seed>>>15,1|seed);x=x+Math.imul(x^x>>>7,61|x)^x;return((x^x>>>14)>>>0)/4294967296};const mine=new WeakSet();H.time=(t,sample=0)=>{v=t*1000;seed=(Math.round(t*1e6)^0x2545f491^Math.imul(sample|0,0x9e3779b9))|0;said=0};H.progress=()=>{said++;try{if(parent!==window)parent.filmHost?.progress?.()}catch{}};H.progressed=()=>said;H.settle=(t)=>{for(const a of document.getAnimations?.()??[]){if(typeof CSSTransition!=='undefined'&&a instanceof CSSTransition){a.finish();continue}if(!mine.has(a)){if(a.playState==='paused'||a.playState==='idle')continue;mine.add(a)}a.pause();a.currentTime=t*1000}}})();`;

/**
 * Canvas 2D font-size anti-jitter grid (rounds `px` font sizes >= 1 px to 1/32 px steps so
 * adjacent sizes never collide in Chromium's glyph cache across frames).
 */
export const FONT_GRID = `(()=>{const SIZE=/^((?:[^"'(),\\/]*?\\s)?)\\+?((?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)px(?=[\\s\\/"'])/i;for(const C of[self.CanvasRenderingContext2D,self.OffscreenCanvasRenderingContext2D]){const d=C&&Object.getOwnPropertyDescriptor(C.prototype,'font');if(!d||!d.set||d.set.__film)continue;const set=function(v){const s=String(v),m=SIZE.exec(s);d.set.call(this,m&&Number(m[2])>=1?m[1]+Math.round(Number(m[2])*32)/32+'px'+s.slice(m[0].length):s)};set.__film=true;Object.defineProperty(C.prototype,'font',{configurable:true,enumerable:true,get:d.get,set})}})();`;

/**
 * Tracks active WebGL contexts created by the page on `window.filmHost.gl` so hosts can recycle
 * pages before Chromium evicts old contexts (> 12–16 active WebGL contexts).
 */
export const GL_COUNT = `(()=>{const H=window.filmHost;if(!H||H.gl!=null)return;H.gl=0;const seen=new WeakSet();for(const C of[window.HTMLCanvasElement,window.OffscreenCanvas]){const P=C&&C.prototype;if(!P||!P.getContext)continue;const get=P.getContext;P.getContext=function getContext(type,attrs,...rest){const isGl=/webgl/i.test(String(type));const nextAttrs=isGl?Object.assign({},attrs,{preserveDrawingBuffer:true}):attrs;const made=get.call(this,type,nextAttrs,...rest);if(made&&isGl&&!seen.has(this)){seen.add(this);H.gl+=1}return made}}})();`;

/** Builds the deterministic host prelude setting `window.filmHost = { version: '0.1', name: 'joy-media', ... }`. */
export function createHostFlag(platform = currentPlatform()): string {
  const isDarwin = platform === 'darwin';
  const isWin32 = platform === 'win32';
  const nudge = isDarwin ? 1e-6 : 0.001;
  return `window.filmHost={version:'0.1',name:'joy-media',seekNudge:${nudge},pictureClock:${isDarwin},reuseWakeFrame:${isWin32},videoOnDemand:${isWin32}};${SEEK_INSIDE_FRAME}${FILM_CLOCK}${FONT_GRID}${GL_COUNT}`;
}

/** Default prelude injected before any script in an `openfilm-0.1` scene document. */
export const HOST_FLAG = createHostFlag();

/** Put `tag` before any script of the page: after `<head>` if present before the first `<script>`, else after doctype. */
export function injectFirst(html: string, tag: string): string {
  const firstScript = html.search(/<script\b/i);
  const prefix = firstScript < 0 ? html : html.slice(0, firstScript);
  const head = /<head\b[^>]*>/i.exec(prefix);
  if (head) {
    return (
      html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
    );
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? doctype[0] + tag + html.slice(doctype[0].length) : tag + html;
}

/** Rewrite `<iframe src=...>` to `<iframe data-film-src=...>` so child frames do not eager-load. */
export function holdPages(html: string): string {
  return html.replace(/<iframe\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag) =>
    tag.replace(
      /(\s)([^\s=>"'/]+)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?/g,
      (attr, space: string, name: string, value = '') =>
        name.toLowerCase() === 'src' ? `${space}data-film-src${value}` : attr,
    ),
  );
}
