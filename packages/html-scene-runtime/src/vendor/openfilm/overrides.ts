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
 * Adapted from OpenFilm commit da6c2f0 (`plugins/film/lib/overrides.mjs`).
 * Non-destructive per-frame DOM overrides applied after `window.film.frame(t)`,
 * with full `restore()` rollback and `c.found[i]` orphaned-selector tracking.
 * 100% browser-safe (zero `node:*` imports, compiles cleanly under `lib: ["ES2022"]`).
 */

export interface FilmTextRun {
  readonly from: number;
  readonly to: number;
  readonly style: Readonly<Record<string, string | number>>;
}

export interface FilmSplitConfig {
  readonly by: 'char' | 'word' | 'line';
  readonly animation: string;
  readonly stagger: number;
  readonly start?: number | undefined;
  readonly order?: 'forward' | 'reverse' | 'center' | 'random' | undefined;
}

export interface FilmOverride {
  readonly at?: string | undefined;
  /** 1-based match index in OpenFilm format (undefined/0 = all matches). */
  readonly n?: number | undefined;
  readonly t?: readonly [number, number] | undefined;
  readonly s?: number | readonly [number, number] | undefined;
  readonly r?: number | undefined;
  readonly style?: Readonly<Record<string, string | number>> | undefined;
  readonly text?: string | undefined;
  readonly runs?: readonly FilmTextRun[] | undefined;
  readonly split?: FilmSplitConfig | undefined;
  readonly lock?: boolean | undefined;
}

export interface DomStyleLike {
  getPropertyValue(prop: string): string;
  getPropertyPriority(prop: string): string;
  setProperty(prop: string, value: string, priority?: string): void;
  removeProperty(prop: string): string | void;
  display?: string;
  animation?: string;
  animationDelay?: string;
}

export interface DomNodeLike {
  readonly nodeType: number;
  data?: string;
  readonly localName?: string;
  textContent: string | null;
  readonly childNodes?: Iterable<DomNodeLike> & { readonly length: number };
  hasAttribute?(name: string): boolean;
  replaceWith?(...nodes: DomNodeLike[]): void;
}

export interface DomElementLike extends DomNodeLike {
  readonly style: DomStyleLike;
  readonly ownerDocument: DomDocumentLike;
  readonly children: Iterable<DomElementLike>;
  readonly childNodes: Iterable<DomNodeLike> & { readonly length: number };
  readonly offsetTop?: number;
  setAttribute(name: string, value: string): void;
  remove?(): void;
  replaceChildren(...nodes: DomNodeLike[]): void;
  normalize(): void;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
}

export interface DomDocumentLike {
  readonly head?: { append(...nodes: DomElementLike[]): void } | null;
  readonly documentElement?: { append(...nodes: DomElementLike[]): void } | null;
  querySelector?(selector: string): DomElementLike | null;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
  createElement(tag: string): DomElementLike;
  createTextNode(text: string): DomNodeLike;
}

export interface DomWindowLike {
  readonly document: DomDocumentLike;
  getComputedStyle?(el: DomElementLike): { readonly display?: string } | null;
}

export interface SavedElementState {
  props: Map<string, [string, string]>;
  texts: Array<[DomNodeLike, string]> | null;
  nodes?: DomNodeLike[] | undefined;
  runs?: string | null | undefined;
  split?: string | null | undefined;
  placeable?: boolean | undefined;
}

export interface OverrideState {
  win: DomWindowLike | null | undefined;
  touched: Map<DomElementLike, SavedElementState>;
  found: boolean[];
}

export function createOverrideState(win: DomWindowLike | null | undefined): OverrideState {
  return { win, touched: new Map(), found: [] };
}

/** A part's mark: what restore takes back out. */
const PART = 'data-film-part';
/** The mark of a stretch of characters in a look of their own (an override's `runs`). */
const RUN = 'data-film-run';

/** A CSS value as an override's style gives it: a number is px where CSS wants a length. */
const cssValue = (prop: string, v: string | number): string =>
  typeof v === 'number' && !/opacity|z-index|font-weight|line-height|flex/.test(prop)
    ? `${v}px`
    : String(v);

/**
 * Applies non-destructive DOM overrides after a frame renders, saving every original property/node
 * in `c.touched` and marking `c.found[i] = true` for each override whose selector matched >= 1 node.
 */
export function override(
  c: OverrideState,
  list: readonly FilmOverride[] = [],
  keyframes: Readonly<Record<string, string>> | null = null,
): void {
  const win = c.win;
  if (!win) return;
  keyframesIn(win.document, list, keyframes);

  const touch = (el: DomElementLike, prop: string): SavedElementState => {
    let saved = c.touched.get(el);
    if (!saved) {
      saved = { props: new Map(), texts: null };
      c.touched.set(el, saved);
    }
    if (!saved.props.has(prop)) {
      saved.props.set(prop, [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
    }
    return saved;
  };

  const set = (el: DomElementLike, prop: string, value: string, priority = ''): void => {
    touch(el, prop);
    el.style.setProperty(prop, value, priority);
  };

  const placeable = (el: DomElementLike): void => {
    if (c.touched.get(el)?.placeable) return;
    if (win.getComputedStyle?.(el)?.display === 'inline') {
      set(el, 'display', 'inline-block', 'important');
    }
    const saved = touch(el, 'translate');
    saved.placeable = true;
  };

  for (const [i, o] of list.entries()) {
    if (o.at === undefined) continue;
    let nodes: DomElementLike[] = [];
    try {
      nodes = [...win.document.querySelectorAll(o.at)];
    } catch {
      continue;
    }
    if (o.n) nodes = nodes.slice(o.n - 1, o.n);
    if (nodes.length > 0) c.found[i] = true;

    for (const el of nodes) {
      const splitKey = o.split ? JSON.stringify([o.split, o.text ?? null, o.runs ?? null]) : null;
      const done = splitKey != null && c.touched.get(el)?.split === splitKey;
      if (o.t || o.s != null || o.r != null) placeable(el);
      if (o.t) set(el, 'translate', `${o.t[0]}px ${o.t[1]}px`);
      if (o.s != null) {
        set(el, 'scale', Array.isArray(o.s) ? `${o.s[0]} ${o.s[1]}` : String(o.s));
      }
      if (o.r != null) set(el, 'rotate', `${o.r}deg`);
      for (const [k, v] of Object.entries(o.style ?? {})) {
        if (k.startsWith('--')) {
          set(el, k, String(v), 'important');
          continue;
        }
        const prop = k.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
        set(el, prop, cssValue(prop, v), 'important');
      }
      if (o.text != null && !done) {
        const saved = touch(el, 'translate');
        if (
          [...el.children].every((ch) => ch.localName === 'br' || Boolean(ch.hasAttribute?.(RUN)))
        ) {
          saved.nodes ??= [...el.childNodes];
          const runs = Array.isArray(o.runs) && o.runs.length ? JSON.stringify(o.runs) : null;
          if (linesOf(el) !== o.text || (saved.runs ?? null) !== runs) {
            el.replaceChildren(...wordsNodes(el.ownerDocument, o.text, runs ? o.runs : null));
            saved.runs = runs;
          }
        } else {
          const parts = [...el.childNodes].filter(
            (n) => n.nodeType === 3 && typeof n.data === 'string' && n.data.trim().length > 0,
          );
          saved.texts ??= parts.map((n) => [n, n.data ?? '']);
          parts.forEach((n, k) => {
            n.data = k ? '' : o.text!;
          });
        }
      }
      if (o.split && !done) {
        const saved = touch(el, 'translate');
        saved.nodes ??= [...el.childNodes];
        splitInto(el, o.split);
        saved.split = splitKey;
      }
    }
  }
}

/**
 * Converts `text` and optional character-range `runs` into DOM text nodes, `<br>` elements,
 * and styled `<span data-film-run>` nodes.
 */
export function wordsNodes(
  doc: DomDocumentLike,
  text: string,
  runs: readonly FilmTextRun[] | null | undefined = null,
): DomNodeLike[] {
  const chars = [...text];
  const marks = new Set<number>([0, chars.length]);
  const looks: Array<{
    from: number;
    to: number;
    style: Readonly<Record<string, string | number>>;
  }> = [];

  for (const r of runs ?? []) {
    const from = Math.max(0, Math.min(chars.length, Math.trunc(Number(r?.from) || 0)));
    const to = Math.max(from, Math.min(chars.length, Math.trunc(Number(r?.to) || 0)));
    if (to <= from || !r.style || typeof r.style !== 'object') continue;
    looks.push({ from, to, style: r.style });
    marks.add(from);
    marks.add(to);
  }

  const cuts = [...marks].sort((a, b) => a - b);
  const out: DomNodeLike[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    let look:
      { from: number; to: number; style: Readonly<Record<string, string | number>> } | undefined;
    for (let li = looks.length - 1; li >= 0; li--) {
      const candidate = looks[li]!;
      if (candidate.from <= a && b <= candidate.to) {
        look = candidate;
        break;
      }
    }
    chars
      .slice(a, b)
      .join('')
      .split('\n')
      .forEach((line, k) => {
        if (k) out.push(doc.createElement('br'));
        if (!look) {
          out.push(doc.createTextNode(line));
          return;
        }
        if (!line) return;
        const span = doc.createElement('span');
        span.setAttribute(RUN, '');
        for (const [key, v] of Object.entries(look.style)) {
          const prop = key.startsWith('--')
            ? key
            : key.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
          span.style.setProperty(
            prop,
            key.startsWith('--') ? String(v) : cssValue(prop, v),
            'important',
          );
        }
        span.textContent = line;
        out.push(span);
      });
  }

  return out.reduce<DomNodeLike[]>((all, n) => {
    const last = all[all.length - 1];
    if (n.nodeType === 3 && last?.nodeType === 3) {
      last.data = (last.data ?? '') + (n.data ?? '');
    } else {
      all.push(n);
    }
    return all;
  }, []);
}

function splitInto(el: DomElementLike, split: FilmSplitConfig): void {
  const doc = el.ownerDocument;
  for (const old of el.querySelectorAll(`[${PART}]`)) {
    old.replaceWith?.(...old.childNodes);
  }
  el.normalize();
  const texts: DomNodeLike[] = [];
  const walk = (n: DomNodeLike): void => {
    for (const ch of [...(n.childNodes ?? [])]) {
      if (ch.nodeType === 3) texts.push(ch);
      else if (ch.nodeType === 1) walk(ch);
    }
  };
  walk(el);
  const parts: DomElementLike[] = [];
  for (const node of texts) {
    const data = node.data ?? '';
    const pieces =
      split.by === 'char'
        ? [...data].map((ch) => (/\s/.test(ch) ? { space: ch } : { word: ch }))
        : data
            .split(/(\s+)/)
            .filter(Boolean)
            .map((w) => (/^\s+$/.test(w) ? { space: w } : { word: w }));
    node.replaceWith?.(
      ...pieces.map((p) => {
        if ('space' in p && p.space !== undefined) return doc.createTextNode(p.space);
        const span = doc.createElement('span');
        span.setAttribute(PART, '');
        span.style.display = 'inline-block';
        span.textContent = p.word ?? '';
        parts.push(span);
        return span;
      }),
    );
  }
  let turns = parts.map((_, i) => i);
  if (split.by === 'line') {
    const tops: number[] = [];
    turns = parts.map((span) => {
      const top = Math.round(span.offsetTop ?? 0);
      let k = tops.findIndex((t) => Math.abs(t - top) < 2);
      if (k < 0) {
        tops.push(top);
        k = tops.length - 1;
      }
      return k;
    });
  }
  const n = Math.max(...turns, 0) + 1;
  const orderOf = (k: number): number =>
    split.order === 'reverse'
      ? n - 1 - k
      : split.order === 'center'
        ? Math.round(Math.abs(k - (n - 1) / 2))
        : split.order === 'random'
          ? (shuffled(n)[k] ?? k)
          : k;
  parts.forEach((span, i) => {
    span.style.animation = split.animation;
    span.style.animationDelay = `${Math.round(((split.start ?? 0) + orderOf(turns[i] ?? 0) * split.stagger) * 1000) / 1000}s`;
  });
}

/** Deterministic Fisher-Yates shuffle for `0..n-1`. */
function shuffled(n: number): number[] {
  const out = [...Array(n).keys()];
  let seed = 0x2545f491 ^ n;
  for (let i = n - 1; i > 0; i--) {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) | 0;
    const j = (seed >>> 0) % (i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

function keyframesIn(
  page: DomDocumentLike,
  list: readonly FilmOverride[],
  keyframes: Readonly<Record<string, string>> | null,
): void {
  const names = new Set<string>();
  for (const o of list) {
    for (const anim of o.at !== undefined ? [o.style?.animation, o.split?.animation] : []) {
      if (typeof anim === 'string') {
        for (const entry of anim.split(',')) {
          const name = entry.trim().split(/\s+/)[0];
          if (name) names.add(name);
        }
      }
    }
  }
  const text = [...names]
    .filter((n) => keyframes?.[n] != null)
    .map((n) => `@keyframes ${n} { ${keyframes![n]} }`)
    .join('\n');
  if (!text && typeof page?.querySelector !== 'function') return;
  let tag = page.querySelector?.('style[data-film-keyframes]') ?? null;
  if (!text) {
    tag?.remove?.();
    return;
  }
  if (!tag) {
    tag = page.createElement('style');
    tag.setAttribute('data-film-keyframes', '');
    (page.head ?? page.documentElement)?.append(tag);
  }
  if (tag.textContent !== text) tag.textContent = text;
}

/** Reads an element's text with `<br>` normalized to `\n`. */
export function linesOf(el: DomElementLike): string {
  return [...el.childNodes]
    .map((n) =>
      n.nodeType === 3
        ? (n.data ?? '')
        : n.localName === 'br'
          ? '\n'
          : n.hasAttribute?.(RUN)
            ? (n.textContent ?? '')
            : '',
    )
    .join('');
}

/** Restores every DOM mutation recorded in `c.touched` and resets `c.found`. */
export function restore(c: OverrideState): void {
  for (const [el, saved] of c.touched) {
    for (const [prop, [value, priority]] of saved.props) {
      if (value) el.style.setProperty(prop, value, priority);
      else el.style.removeProperty(prop);
    }
    if (saved.nodes) el.replaceChildren(...saved.nodes);
    else if (saved.texts) {
      for (const [node, data] of saved.texts) node.data = data;
    }
    if (saved.split) {
      for (const part of el.querySelectorAll(`[${PART}]`)) {
        part.replaceWith?.(...part.childNodes);
      }
      el.normalize();
    }
  }
  c.touched = new Map();
  c.found = [];
}

/** Returns every override selector in `list` that failed to match any element (`!found[i]`). */
export function collectOrphanedOverrideSelectors(
  list: readonly { readonly at?: string | undefined }[],
  found: readonly boolean[],
): string[] {
  const orphaned: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const selector = list[i]?.at;
    if (typeof selector === 'string' && selector.length > 0 && !found[i] && !seen.has(selector)) {
      seen.add(selector);
      orphaned.push(selector);
    }
  }
  return orphaned;
}

/**
 * Self-contained browser script installing `window.__joyOverrides` inside a scene document
 * (used identically by Playwright `FilmPage` and sandboxed browser preview iframes).
 */
export const OVERRIDES_PAGE_SCRIPT = `(()=>{if(window.__joyOverrides)return;
const PART='data-film-part',RUN='data-film-run';
const cssValue=(prop,v)=>typeof v==='number'&&!/opacity|z-index|font-weight|line-height|flex/.test(prop)?v+'px':String(v);
function linesOf(el){return[...el.childNodes].map((n)=>n.nodeType===3?n.data:n.localName==='br'?'\\n':n.hasAttribute?.(RUN)?n.textContent:'').join('');}
function wordsNodes(doc,text,runs=null){
  const chars=[...text];const marks=new Set([0,chars.length]);const looks=[];
  for(const r of runs??[]){const from=Math.max(0,Math.min(chars.length,Math.trunc(Number(r?.from)||0)));const to=Math.max(from,Math.min(chars.length,Math.trunc(Number(r?.to)||0)));if(to<=from||!r.style||typeof r.style!=='object')continue;looks.push({from,to,style:r.style});marks.add(from);marks.add(to);}
  const cuts=[...marks].sort((a,b)=>a-b);const out=[];
  for(let i=0;i+1<cuts.length;i++){const a=cuts[i],b=cuts[i+1];let look;for(let li=looks.length-1;li>=0;li--){if(looks[li].from<=a&&b<=looks[li].to){look=looks[li];break;}}
    chars.slice(a,b).join('').split('\\n').forEach((line,k)=>{if(k)out.push(doc.createElement('br'));if(!look){out.push(doc.createTextNode(line));return;}if(!line)return;const span=doc.createElement('span');span.setAttribute(RUN,'');for(const[key,v]of Object.entries(look.style)){const prop=key.startsWith('--')?key:key.replace(/[A-Z]/g,(ch)=>'-'+ch.toLowerCase());span.style.setProperty(prop,key.startsWith('--')?String(v):cssValue(prop,v),'important');}span.textContent=line;out.push(span);});}
  return out.reduce((all,n)=>{const last=all[all.length-1];if(n.nodeType===3&&last?.nodeType===3)last.data+=n.data;else all.push(n);return all;},[]);
}
function restore(c){
  for(const[el,saved]of c.touched){
    for(const[prop,[value,priority]]of saved.props){if(value)el.style.setProperty(prop,value,priority);else el.style.removeProperty(prop);}
    if(saved.nodes)el.replaceChildren(...saved.nodes);else if(saved.texts)for(const[node,data]of saved.texts)node.data=data;
    if(saved.split){for(const part of el.querySelectorAll('['+PART+']'))part.replaceWith(...part.childNodes);el.normalize();}
  }
  c.touched=new Map();c.found=[];
}
function override(c,list=[]){
  const win=c.win;if(!win)return;
  const touch=(el,prop)=>{let saved=c.touched.get(el);if(!saved){saved={props:new Map(),texts:null};c.touched.set(el,saved);}if(!saved.props.has(prop))saved.props.set(prop,[el.style.getPropertyValue(prop),el.style.getPropertyPriority(prop)]);return saved;};
  const set=(el,prop,value,priority='')=>{touch(el,prop);el.style.setProperty(prop,value,priority);};
  const placeable=(el)=>{if(c.touched.get(el)?.placeable)return;if(win.getComputedStyle?.(el)?.display==='inline')set(el,'display','inline-block','important');touch(el,'translate').placeable=true;};
  for(const[i,o]of list.entries()){
    if(o.at===undefined)continue;
    let nodes=[];try{nodes=[...win.document.querySelectorAll(o.at)];}catch{continue;}
    if(o.n)nodes=nodes.slice(o.n-1,o.n);
    if(nodes.length)c.found[i]=true;
    for(const el of nodes){
      if(o.t||o.s!=null||o.r!=null)placeable(el);
      if(o.t)set(el,'translate',o.t[0]+'px '+o.t[1]+'px');
      if(o.s!=null)set(el,'scale',Array.isArray(o.s)?o.s[0]+' '+o.s[1]:String(o.s));
      if(o.r!=null)set(el,'rotate',o.r+'deg');
      for(const[k,v]of Object.entries(o.style??{})){if(k.startsWith('--')){set(el,k,String(v),'important');continue;}const prop=k.replace(/[A-Z]/g,(ch)=>'-'+ch.toLowerCase());set(el,prop,cssValue(prop,v),'important');}
      if(o.text!=null){
        const saved=touch(el,'translate');
        if([...el.children].every((ch)=>ch.localName==='br'||ch.hasAttribute?.(RUN))){
          saved.nodes??=[...el.childNodes];
          const runs=Array.isArray(o.runs)&&o.runs.length?JSON.stringify(o.runs):null;
          if(linesOf(el)!==o.text||(saved.runs??null)!==runs){el.replaceChildren(...wordsNodes(el.ownerDocument,o.text,runs?o.runs:null));saved.runs=runs;}
        }else{
          const parts=[...el.childNodes].filter((n)=>n.nodeType===3&&n.data.trim());
          saved.texts??=parts.map((n)=>[n,n.data]);
          parts.forEach((n,k)=>{n.data=k?'':o.text;});
        }
      }
    }
  }
}
function toFilmOverrides(domOverrides){
  if(!Array.isArray(domOverrides))return[];
  return domOverrides.map((o)=>{
    const style=Object.assign({},o.style||{});
    if(o.hidden===true)style.display='none';
    const out={at:o.at};
    if(typeof o.n==='number'&&Number.isSafeInteger(o.n)&&o.n>=0)out.n=o.n+1;
    if(Array.isArray(o.translatePx)&&o.translatePx.length===2)out.t=o.translatePx;
    if(o.scale!==undefined)out.s=o.scale;
    if(o.rotateDeg!==undefined)out.r=o.rotateDeg;
    if(Object.keys(style).length>0)out.style=style;
    if(typeof o.text==='string')out.text=o.text;
    if(Array.isArray(o.runs)&&o.runs.length>0)out.runs=o.runs;
    if(o.locked===true)out.lock=true;
    return out;
  });
}
const state={win:window,touched:new Map(),found:[]};
window.__joyOverrides={
  state,override,restore,wordsNodes,linesOf,toFilmOverrides,
  restoreAll(){restore(state);},
  applyDomOverrides(domOverrides){
    const list=toFilmOverrides(domOverrides);
    state.found=[];
    override(state,list);
    const orphaned=[];const seen=new Set();
    for(let i=0;i<list.length;i++){const sel=list[i]?.at;if(typeof sel==='string'&&sel.length>0&&!state.found[i]&&!seen.has(sel)){seen.add(sel);orphaned.push(sel);}}
    return orphaned;
  }
};
})();`;
