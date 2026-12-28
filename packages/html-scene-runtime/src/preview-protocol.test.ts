import { describe, expect, it } from 'vitest';
import { starterManifest } from './template.js';
import {
  createOpenFilmIframeDescriptor,
  createSandboxedIframeDescriptor,
  ScenePreviewSession,
  validateScenePreviewEvent,
  validateScenePreviewMessage,
} from './preview-protocol.js';
import type { ScenePreviewMessage } from './preview-protocol.js';

describe('sandboxed scene preview protocol', () => {
  it('generates an allow-scripts-only iframe document with a manifest CSP', () => {
    const descriptor = createSandboxedIframeDescriptor(starterManifest(), 'blob:joy-scene-bundle');
    expect(descriptor.sandbox).toBe('allow-scripts');
    expect(descriptor.srcDoc).toContain('Content-Security-Policy');
    expect(descriptor.srcDoc).toContain('blob:joy-scene-bundle');
    expect(descriptor.srcDoc).toContain("window.addEventListener('message', receive)");
    expect(descriptor.srcDoc).toContain('event.source !== window.parent');
    expect(descriptor.srcDoc).toContain('joy.scene.update.v1');
    // Capture must paint laid-out DOM (SVG HTML embedding taints canvas in Chromium).
    expect(descriptor.srcDoc).toContain('paintTree');
    expect(descriptor.srcDoc).toContain('getBoundingClientRect');
    expect(descriptor.srcDoc).not.toContain('image/svg+xml');
    expect(descriptor.csp).toContain('script-src');
    expect(descriptor.csp).toContain('blob:');
    expect(descriptor.csp).toContain("connect-src 'none'");
    expect(() =>
      createSandboxedIframeDescriptor(starterManifest(), 'https://untrusted.invalid/a.js'),
    ).toThrow('controlled blob:');
  });

  it('accepts only well-formed preview messages and events', () => {
    expect(
      validateScenePreviewMessage({
        type: 'joy.scene.update.v1',
        instanceId: 'scene-1',
        timeUs: 100,
        variables: { title: 'JOY', enabled: true },
      }),
    ).toMatchObject({ type: 'joy.scene.update.v1', timeUs: 100 });
    expect(
      validateScenePreviewMessage({ type: 'joy.scene.update.v1', instanceId: 'x' }),
    ).toBeUndefined();
    expect(validateScenePreviewMessage({ type: 'other', instanceId: 'x' })).toBeUndefined();
    expect(
      validateScenePreviewEvent({
        type: 'joy.scene.failure.v1',
        instanceId: 'scene-1',
        diagnostic: { code: 'SCENE_RUNTIME', message: 'bad scene', path: 'source' },
      }),
    ).toMatchObject({ type: 'joy.scene.failure.v1' });
    expect(validateScenePreviewEvent({ type: 'joy.scene.ready.v1' })).toBeUndefined();
  });

  it('accepts capture messages and surface events', () => {
    expect(
      validateScenePreviewMessage({
        type: 'joy.scene.capture.v1',
        instanceId: 'scene-1',
        requestId: 'r1',
        width: 64,
        height: 64,
      }),
    ).toMatchObject({ type: 'joy.scene.capture.v1', requestId: 'r1' });
    expect(
      validateScenePreviewEvent({
        type: 'joy.scene.surface.v1',
        instanceId: 'scene-1',
        requestId: 'r1',
        width: 2,
        height: 2,
        rgba: new ArrayBuffer(16),
      }),
    ).toMatchObject({ type: 'joy.scene.surface.v1', width: 2 });
  });

  it('suspends offscreen instances and suppresses time updates until resumed', () => {
    const sent: ScenePreviewMessage[] = [];
    const session = new ScenePreviewSession('scene-1', {
      postMessage: (message) => sent.push(message),
    });
    expect(session.update(0, { title: 'JOY' })).toBe(true);
    session.suspend();
    expect(session.suspended).toBe(true);
    expect(session.update(1, { title: 'hidden' })).toBe(false);
    session.resume();
    expect(session.update(2, { title: 'back' })).toBe(true);
    expect(() => session.update(-1, {})).toThrow('non-negative safe integer');
    expect(sent.map((message) => message.type)).toEqual([
      'joy.scene.update.v1',
      'joy.scene.suspend.v1',
      'joy.scene.resume.v1',
      'joy.scene.update.v1',
    ]);
    expect(() => new ScenePreviewSession('', { postMessage: () => undefined })).toThrow(
      'non-empty',
    );
    const captureSent: ScenePreviewMessage[] = [];
    const captureSession = new ScenePreviewSession('scene-1', {
      postMessage: (message) => captureSent.push(message),
    });
    expect(captureSession.capture('req-1', 32, 48)).toBe(true);
    expect(captureSent[0]).toMatchObject({
      type: 'joy.scene.capture.v1',
      requestId: 'req-1',
      width: 32,
      height: 48,
    });
  });
});
import { runInNewContext } from 'node:vm';
import { findFirstPartyScene } from './first-party.js';

describe('HTML scene capture text metrics', () => {
  it.each([
    [
      'joy.firstparty.lower-third',
      { name: 'Alex Morgan', role: 'Creative Director', accent: '#e9b949' },
      'Creative Director',
    ],
    [
      'joy.firstparty.product-card',
      { product: 'Signature Blend', price: '$24', accent: '#e9b949' },
      'Signature Blend',
    ],
  ] as const)(
    'keeps actual %s labels and plates aligned across capture densities',
    (sceneId, variables, target) => {
      const scene = findFirstPartyScene(sceneId)!;
      const React = {
        createElement: (
          tag: string,
          props: { style?: Record<string, unknown> } | null,
          ...children: unknown[]
        ) => ({ tag, props: props ?? {}, children: children.flat() }),
      };
      const sceneContext: { React: typeof React; __joyScene?: (ctx: unknown) => unknown } = {
        React,
      };
      runInNewContext(scene.source, sceneContext);
      const tree = sceneContext.__joyScene!({ variables, progress: 1, timeUs: 1_000_000 });
      let serial = 0;
      type ElementNode = {
        nodeType: number;
        firstChild?: unknown;
        nextSibling?: unknown;
        parentElement?: ElementNode;
        textContent?: string;
        style?: Record<string, unknown>;
        getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
      };
      const makeNode = (item: unknown, parent?: ElementNode): ElementNode => {
        if (typeof item === 'string' || typeof item === 'number')
          return {
            nodeType: 3,
            textContent: String(item),
            ...(parent === undefined ? {} : { parentElement: parent }),
          };
        const value = item as { props: { style?: Record<string, unknown> }; children: unknown[] };
        const index = serial++;
        const element: ElementNode = {
          nodeType: 1,
          style: value.props.style ?? {},
          getBoundingClientRect: () => ({
            left: 80 + index * 11,
            top: 120 + index * 70,
            width: 720,
            height: 80,
          }),
        };
        const children = value.children
          .filter((child) => child !== null && child !== undefined && child !== false)
          .map((child) => makeNode(child, element));
        for (let i = 0; i + 1 < children.length; i++) children[i]!.nextSibling = children[i + 1];
        element.firstChild = children[0];
        return element;
      };
      const root: ElementNode = {
        nodeType: 1,
        style: {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }),
      };
      root.firstChild = makeNode(tree, root);
      const capture = (scale: number) => {
        const draws: Array<{
          text: string;
          x: number;
          y: number;
          fontPixels: number;
          maxWidth: number;
        }> = [];
        let rects = 0;
        let sx = 1;
        let sy = 1;
        const stack: Array<[number, number]> = [];
        const ctx = {
          font: '',
          fillStyle: '',
          strokeStyle: '',
          globalAlpha: 1,
          lineWidth: 1,
          textBaseline: '',
          save: () => {
            stack.push([sx, sy]);
          },
          restore: () => {
            [sx, sy] = stack.pop()!;
          },
          scale: (x: number, y: number) => {
            sx *= x;
            sy *= y;
          },
          clearRect: () => undefined,
          fillRect: () => {
            rects++;
          },
          strokeRect: () => undefined,
          measureText: () => ({ width: 100 }),
          fillText: (text: string, x: number, y: number, maxWidth: number) => {
            draws.push({
              text,
              x: x * sx,
              y: y * sy,
              fontPixels: (parseFloat(ctx.font) || 16) * sy,
              maxWidth: maxWidth * sx,
            });
          },
          getImageData: () => ({ data: new Uint8ClampedArray(4) }),
        };
        let receive!: (event: unknown) => void;
        const parent = { postMessage: () => undefined };
        const window = {
          parent,
          addEventListener: (_: string, cb: typeof receive) => {
            receive = cb;
          },
          getComputedStyle: (node: ElementNode) => {
            const s = node.style ?? {};
            const fontSize = typeof s.fontSize === 'number' ? s.fontSize : 16;
            return {
              display: 'block',
              visibility: 'visible',
              opacity: String(s.opacity ?? 1),
              color: s.color ?? '#fff',
              font: `${fontSize}px sans-serif`,
              fontSize: `${fontSize}px`,
              backgroundColor: s.background ?? 'transparent',
              borderTopWidth: '0',
              borderTopColor: 'transparent',
            };
          },
        };
        const document = {
          getElementById: () => root,
          createElement: () => ({ width: 0, height: 0, getContext: () => ctx }),
        };
        const descriptor = createSandboxedIframeDescriptor(starterManifest(), 'blob:scene');
        const script = descriptor.srcDoc.match(/<script>([\s\S]*?)<\/script>/)![1]!;
        runInNewContext(script, { window, document, Uint8ClampedArray });
        receive({
          source: parent,
          data: {
            type: 'joy.scene.capture.v1',
            instanceId: 'x',
            requestId: 'one',
            width: Math.round(1080 * scale),
            height: Math.round(1920 * scale),
          },
        });
        expect(rects).toBeGreaterThan(0);
        expect(draws.some((draw) => draw.text === target)).toBe(true);
        return draws;
      };
      const reference = capture(1);
      for (const scale of [0.25, 1.4]) {
        const scaled = capture(scale);
        expect(scaled.map((draw) => draw.text)).toEqual(reference.map((draw) => draw.text));
        for (let i = 0; i < reference.length; i++) {
          expect(scaled[i]!.x).toBeCloseTo(reference[i]!.x * scale, 4);
          expect(scaled[i]!.y).toBeCloseTo(reference[i]!.y * scale, 4);
          expect(scaled[i]!.fontPixels).toBeCloseTo(reference[i]!.fontPixels * scale, 4);
          expect(scaled[i]!.maxWidth).toBeCloseTo(reference[i]!.maxWidth * scale, 4);
        }
      }
    },
  );

  it('inlines relative openfilm-0.1 CSS, JS, and SVG sidecar files into srcDoc for sandboxed preview and export', () => {
    const html = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="css/styles.css">',
      '</head><body>',
      '<img src="./icon.svg" alt="mark">',
      '<script src="app.js"></script>',
      '</body></html>',
    ].join('');
    const descriptor = createOpenFilmIframeDescriptor(html, {
      transparentBackground: true,
      entryPath: 'index.html',
      inlineFiles: {
        'index.html': html,
        'css/styles.css': 'body { color: #16C784; }',
        'app.js': 'window.film = { frame(t) { return t; } };',
        'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      },
    });
    expect(descriptor.srcDoc).toContain(
      '<style data-joy-inline-href="css/styles.css">body { color: #16C784; }</style>',
    );
    expect(descriptor.srcDoc).toContain('src="data:text/javascript;base64,');
    expect(descriptor.srcDoc).toContain('src="data:image/svg+xml;base64,');
    expect(descriptor.srcDoc).not.toContain('<link ');
    expect(descriptor.srcDoc).not.toContain('src="app.js"');
  });

  it('injects importmap for /__joy/libs/beat-reactive.js + inline JS modules and rewrites /__joy/fonts/* links', () => {
    const html = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="/__joy/fonts/vazirmatn.css">',
      '</head><body>',
      '<script type="module" src="/__joy/libs/beat-reactive.js"></script>',
      '</body></html>',
    ].join('');
    const descriptor = createOpenFilmIframeDescriptor(html, {
      transparentBackground: true,
      entryPath: 'index.html',
      inlineFiles: {
        'index.html': html,
        'helper.js': 'export const value = 42;',
        'nested/util.mjs': 'export const ok = true;',
      },
    });
    const importMapMatch = descriptor.srcDoc.match(/<script type="importmap">([\s\S]*?)<\/script>/);
    expect(importMapMatch).not.toBeNull();
    const importMap = JSON.parse(importMapMatch![1]!) as { imports: Record<string, string> };
    expect(importMap.imports['/__joy/libs/beat-reactive.js']).toMatch(
      /^data:text\/javascript;base64,/,
    );
    expect(importMap.imports['/__joy/libs/beat-reactive.mjs']).toMatch(
      /^data:text\/javascript;base64,/,
    );
    expect(importMap.imports['./helper.js']).toMatch(/^data:text\/javascript;base64,/);
    expect(importMap.imports['/nested/util.mjs']).toMatch(/^data:text\/javascript;base64,/);
    expect(descriptor.srcDoc).not.toContain('<link ');
    expect(descriptor.srcDoc).toContain('data-joy-font-mount="/__joy/fonts/vazirmatn.css"');
    expect(descriptor.srcDoc).not.toContain('src="/__joy/libs/beat-reactive.js"');
  });

  it('forces preserveDrawingBuffer: true in GL_COUNT WebGL context wrapper and paints <img> + RTL text in openfilm preview bridge', () => {
    const descriptor = createOpenFilmIframeDescriptor(
      '<!doctype html><html><head></head><body></body></html>',
    );
    const preludeScript = descriptor.srcDoc.match(/<script>([\s\S]*?)<\/script>/)![1]!;

    // 1. Verify WebGL getContext forces preserveDrawingBuffer: true
    let receivedAttrs: unknown;
    let received2dAttrs: unknown;
    function FakeHtmlCanvas() {}
    FakeHtmlCanvas.prototype.getContext = function (type: string, attrs?: unknown) {
      if (type === '2d') {
        received2dAttrs = attrs;
        return {};
      }
      receivedAttrs = attrs;
      return {};
    };
    const imgNode = {
      nodeType: 1,
      tagName: 'IMG',
      complete: true,
      naturalWidth: 64,
      style: {},
      getBoundingClientRect: () => ({ left: 10, top: 20, right: 74, width: 64, height: 32 }),
      firstChild: null,
      nextSibling: null,
    };
    const textEl = {
      nodeType: 1,
      tagName: 'DIV',
      style: { direction: 'rtl', textAlign: 'right' },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, width: 200, height: 40 }),
      firstChild: null as unknown,
      nextSibling: null,
    };
    textEl.firstChild = {
      nodeType: 3,
      textContent: 'سلام',
      parentElement: textEl,
      nextSibling: null,
    };
    imgNode.nextSibling = textEl as unknown as null;
    const body = {
      nodeType: 1,
      tagName: 'BODY',
      style: {},
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, width: 200, height: 100 }),
      firstChild: imgNode,
      nextSibling: null,
    };

    const drawnImages: unknown[] = [];
    const drawnTexts: Array<{ text: string; direction: string; textAlign: string; x: number }> = [];
    const ctx = {
      font: '',
      fillStyle: '',
      globalAlpha: 1,
      textBaseline: '',
      direction: 'ltr',
      textAlign: 'left',
      save: () => undefined,
      restore: () => undefined,
      scale: () => undefined,
      clearRect: () => undefined,
      fillRect: () => undefined,
      drawImage: (el: unknown) => drawnImages.push(el),
      fillText: (text: string, x: number) =>
        drawnTexts.push({ text, direction: ctx.direction, textAlign: ctx.textAlign, x }),
      getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    };

    let receive!: (event: unknown) => void;
    const parent = { postMessage: () => undefined };
    const win: Record<string, unknown> = {
      parent,
      innerWidth: 200,
      innerHeight: 100,
      HTMLCanvasElement: FakeHtmlCanvas,
      OffscreenCanvas: undefined,
      requestAnimationFrame: (cb: (ts: number) => void) => cb(0),
      addEventListener: (name: string, cb: typeof receive) => {
        if (name === 'message') receive = cb;
      },
      getComputedStyle: (el: { style?: Record<string, string> }) => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        backgroundColor: 'transparent',
        color: '#fff',
        font: '16px sans-serif',
        fontSize: '16px',
        direction: el.style?.direction ?? 'ltr',
        textAlign: el.style?.textAlign ?? '',
      }),
    };
    const doc = {
      readyState: 'loading',
      body,
      documentElement: body,
      addEventListener: () => undefined,
      createElement: () => ({ width: 0, height: 0, getContext: () => ctx }),
    };

    runInNewContext(preludeScript, {
      window: win,
      self: win,
      document: doc,
      performance: { now: () => 0 },
      Date,
      Math,
      WeakSet,
      Promise,
      Uint8ClampedArray,
      setTimeout,
      clearTimeout,
    });

    const canvasInstance = new (
      FakeHtmlCanvas as unknown as new () => {
        getContext: (type: string, attrs?: unknown) => unknown;
      }
    )();
    canvasInstance.getContext('webgl2', { antialias: true, preserveDrawingBuffer: false });
    expect(receivedAttrs).toEqual({ antialias: true, preserveDrawingBuffer: true });
    canvasInstance.getContext('2d', { willReadFrequently: true });
    expect(received2dAttrs).toEqual({ willReadFrequently: true });

    receive({
      source: parent,
      data: {
        type: 'joy.scene.capture.v1',
        instanceId: 'openfilm-1',
        requestId: 'req-1',
        width: 200,
        height: 100,
      },
    });
    return Promise.resolve().then(() => {
      expect(drawnImages).toEqual([imgNode]);
      expect(drawnTexts).toEqual([{ text: 'سلام', direction: 'rtl', textAlign: 'right', x: 200 }]);
    });
  });

  it('BUG-v124-07: OPENFILM_PREVIEW_BRIDGE boots waitReady() and drives window.openfilm.render(t) when window.film is absent', async () => {
    const descriptor = createOpenFilmIframeDescriptor('<html><body></body></html>', {
      transparentBackground: true,
    });
    const script = descriptor.srcDoc.match(/<script>([\s\S]*?)<\/script>/)![1]!;

    let receive!: (event: unknown) => void;
    const posted: Array<Record<string, unknown>> = [];
    const renderedTimes: number[] = [];
    const parent = {
      postMessage: (msg: Record<string, unknown>) => {
        posted.push(msg);
      },
    };
    const windowObj: Record<string, unknown> = {
      parent,
      innerWidth: 1080,
      innerHeight: 1920,
      requestAnimationFrame: (cb: (ts: number) => void) => cb(0),
      openfilm: {
        render: (t: number) => {
          renderedTimes.push(t);
        },
      },
      addEventListener: (name: string, cb: typeof receive) => {
        if (name === 'message') receive = cb;
      },
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        backgroundColor: 'transparent',
      }),
    };
    const bodyNode = {
      nodeType: 1,
      firstChild: undefined,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1080, height: 1920 }),
    };
    const documentObj = {
      readyState: 'complete',
      body: bodyNode,
      documentElement: bodyNode,
      fonts: { ready: Promise.resolve() },
      addEventListener: () => undefined,
      createElement: () => ({ width: 0, height: 0, getContext: () => null }),
    };

    runInNewContext(script, {
      window: windowObj,
      self: windowObj,
      document: documentObj,
      performance: { now: () => 0 },
      Date,
      Math,
      WeakSet,
      Promise,
      Uint8ClampedArray,
      setTimeout,
      clearTimeout,
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(windowObj['__MANUAL_RENDER']).toBe(true);
    expect(posted.some((m) => m['type'] === 'joy.scene.ready.v1')).toBe(true);
    expect(posted.some((m) => m['type'] === 'joy.scene.failure.v1')).toBe(false);

    receive({
      source: parent,
      data: {
        type: 'joy.scene.update.v1',
        instanceId: 'openfilm-fallback',
        timeUs: 2_500_000,
        variables: {},
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(renderedTimes).toEqual([2.5]);
  });
});
