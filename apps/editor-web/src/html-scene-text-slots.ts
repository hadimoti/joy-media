import type { AgentHtmlSceneRecordV1, HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';

export interface EditableHtmlSceneTextSlot {
  readonly selector: string;
  readonly defaultText: string;
  readonly label: string;
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IMG']);

function escapeCssIdent(ident: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(ident);
  }
  return ident.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function buildUniqueSelector(el: Element, doc: Document): string {
  const id = el.getAttribute('id')?.trim();
  if (id) {
    const byId = `#${escapeCssIdent(id)}`;
    try {
      if (doc.querySelectorAll(byId).length === 1) return byId;
    } catch {
      /* fallback below */
    }
  }

  // Try anchoring to nearest ancestor with an id + element's distinctive classes.
  let ancestor: Element | null = el.parentElement;
  let ancestorId: string | undefined;
  while (ancestor && ancestor !== doc.body) {
    const aid = ancestor.getAttribute('id')?.trim();
    if (aid) {
      ancestorId = aid;
      break;
    }
    ancestor = ancestor.parentElement;
  }

  const classes = Array.from(el.classList).filter((c) => c.trim().length > 0);
  if (ancestorId) {
    const anchor = `#${escapeCssIdent(ancestorId)}`;
    for (const cls of classes) {
      const candidate = `${anchor} .${escapeCssIdent(cls)}`;
      try {
        if (doc.querySelectorAll(candidate).length === 1) return candidate;
      } catch {
        /* continue */
      }
    }
    if (classes.length >= 2) {
      const candidate = `${anchor} .${classes.map(escapeCssIdent).join('.')}`;
      try {
        if (doc.querySelectorAll(candidate).length === 1) return candidate;
      } catch {
        /* continue */
      }
    }
  }

  // Full deterministic path up to body or nearest id ancestor.
  const segments: string[] = [];
  let current: Element | null = el;
  while (current && current !== doc.body && current !== doc.documentElement) {
    const curId = current.getAttribute('id')?.trim();
    if (curId) {
      segments.unshift(`#${escapeCssIdent(curId)}`);
      break;
    }
    const tag = current.tagName.toLowerCase();
    const parent: Element | null = current.parentElement;
    if (!parent) {
      segments.unshift(tag);
      break;
    }
    const sameTagSiblings = Array.from(parent.children).filter(
      (child) => child.tagName === current!.tagName,
    );
    if (sameTagSiblings.length === 1) {
      segments.unshift(tag);
    } else {
      const idx = sameTagSiblings.indexOf(current) + 1;
      segments.unshift(`${tag}:nth-of-type(${idx})`);
    }
    current = parent;
  }
  return segments.join(' > ');
}

function hasDirectTextContent(el: Element): boolean {
  for (let node = el.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 3 && (node.textContent ?? '').trim().length > 0) {
      return true;
    }
  }
  return false;
}

function buildHumanLabel(el: Element, index: number): string {
  const id = el.getAttribute('id')?.trim();
  if (id) return id;
  let ancestor: Element | null = el.parentElement;
  while (ancestor && ancestor.tagName !== 'BODY') {
    const aid = ancestor.getAttribute('id')?.trim();
    if (aid) {
      const classes = Array.from(el.classList);
      const cls =
        classes.find((c) => /^l\d+$|^line\d+$/i.test(c)) ??
        classes.find((c) => /^accent$|^title$|^sub/i.test(c));
      return cls ? `${aid} · ${cls}` : `${aid} #${index + 1}`;
    }
    ancestor = ancestor.parentElement;
  }
  return `${el.tagName.toLowerCase()} #${index + 1}`;
}

/**
 * Extracts deterministic editable text elements from an `openfilm-0.1` HTML scene's entry markup
 * so users can edit captions/titles non-destructively via `HtmlSceneDomOverrideV1`.
 */
export function extractEditableHtmlSceneTexts(
  scene: AgentHtmlSceneRecordV1 | undefined,
): readonly EditableHtmlSceneTextSlot[] {
  if (scene === undefined) return [];
  const entryHtml = scene.inlineFiles?.[scene.entryPath] ?? scene.inlineFiles?.['index.html'] ?? '';
  if (entryHtml.trim().length === 0) return [];
  if (typeof DOMParser === 'undefined') return [];

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(entryHtml, 'text/html');
    const body = doc.body;
    if (!body) return [];

    const slots: EditableHtmlSceneTextSlot[] = [];
    const seenSelectors = new Set<string>();

    const walk = (node: Element): void => {
      if (SKIP_TAGS.has(node.tagName)) return;
      if (hasDirectTextContent(node) && node.children.length === 0) {
        const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text.length > 0) {
          const selector = buildUniqueSelector(node, doc);
          if (selector.length > 0 && !seenSelectors.has(selector)) {
            seenSelectors.add(selector);
            slots.push({
              selector,
              defaultText: text,
              label: buildHumanLabel(node, slots.length),
            });
          }
        }
        return;
      }
      for (const child of Array.from(node.children)) {
        walk(child);
      }
    };

    for (const child of Array.from(body.children)) {
      walk(child);
    }
    return slots;
  } catch {
    return [];
  }
}

/** Safely reads an `openfilm-0.1` agent HTML scene record from a project object. */
export function getAgentHtmlSceneRecord(
  project: unknown,
  sceneId: string | undefined,
): AgentHtmlSceneRecordV1 | undefined {
  if (sceneId === undefined || project === null || typeof project !== 'object') return undefined;
  const map = (
    project as { readonly agentHtmlScenes?: Readonly<Record<string, AgentHtmlSceneRecordV1>> }
  ).agentHtmlScenes;
  return map?.[sceneId];
}

/**
 * Upserts or clears a non-destructive `text` DOM override for a specific selector.
 */
export function upsertHtmlSceneTextOverride(
  overrides: readonly HtmlSceneDomOverrideV1[],
  selector: string,
  nextText: string,
  defaultText: string,
): readonly HtmlSceneDomOverrideV1[] {
  const existingIndex = overrides.findIndex((item) => item.at === selector && item.n === undefined);
  if (nextText === defaultText) {
    if (existingIndex < 0) return overrides;
    const existing = overrides[existingIndex]!;
    const { text: _removed, ...rest } = existing;
    const hasOtherOverrides =
      rest.translatePx !== undefined ||
      rest.scale !== undefined ||
      rest.rotateDeg !== undefined ||
      rest.hidden === true ||
      (rest.runs !== undefined && rest.runs.length > 0) ||
      (rest.style !== undefined && Object.keys(rest.style).length > 0);
    if (!hasOtherOverrides) {
      return overrides.filter((_, idx) => idx !== existingIndex);
    }
    return overrides.map((item, idx) => (idx === existingIndex ? rest : item));
  }
  if (existingIndex >= 0) {
    return overrides.map((item, idx) =>
      idx === existingIndex ? { ...item, text: nextText } : item,
    );
  }
  return [...overrides, { at: selector, text: nextText }];
}

/**
 * Strips only `text` overrides from `overrides`, preserving non-text DOM overrides
 * (`translatePx`, `scale`, `rotateDeg`, `hidden`, `runs`, `style`).
 */
export function clearHtmlSceneTextOverrides(
  overrides: readonly HtmlSceneDomOverrideV1[],
): readonly HtmlSceneDomOverrideV1[] {
  const next: HtmlSceneDomOverrideV1[] = [];
  for (const item of overrides) {
    if (item.text === undefined) {
      next.push(item);
      continue;
    }
    const { text: _removed, ...rest } = item;
    const hasOtherOverrides =
      rest.translatePx !== undefined ||
      rest.scale !== undefined ||
      rest.rotateDeg !== undefined ||
      rest.hidden === true ||
      (rest.runs !== undefined && rest.runs.length > 0) ||
      (rest.style !== undefined && Object.keys(rest.style).length > 0);
    if (hasOtherOverrides) {
      next.push(rest);
    }
  }
  return next;
}
