export type DomChild = Node | string | null | undefined | false;

export interface ElementOptions {
  className?: string;
  id?: string;
  text?: string;
  attrs?: Record<string, string | boolean | undefined>;
  dataset?: Record<string, string | undefined>;
  on?: Record<string, (event: Event) => void>;
}

const FORBIDDEN_ATTR_NAMES = new Set(['srcdoc', 'innerhtml', 'outerhtml']);

/**
 * Allows strictly absolute `http:` and `https:` URLs with no ASCII control characters.
 */
export function isSafeHttpUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  return parsed.href;
}

export function appendChildren(doc: Document, parent: Node, children: readonly DomChild[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    if (typeof child === 'string') {
      parent.appendChild(doc.createTextNode(child));
    } else {
      parent.appendChild(child);
    }
  }
}

export function clearElement(element: Element): void {
  element.textContent = '';
}

export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  options?: ElementOptions,
  ...children: DomChild[]
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (options) {
    if (options.className !== undefined && options.className.length > 0) {
      element.setAttribute('class', options.className);
    }
    if (options.id !== undefined) {
      element.setAttribute('id', options.id);
    }
    if (options.attrs) {
      for (const [key, value] of Object.entries(options.attrs)) {
        if (value === undefined || value === false) {
          continue;
        }
        const lower = key.toLowerCase();
        if (lower.startsWith('on') || FORBIDDEN_ATTR_NAMES.has(lower)) {
          throw new Error(`Disallowed DOM attribute: ${key}`);
        }
        element.setAttribute(key, value === true ? '' : value);
      }
    }
    if (options.dataset) {
      for (const [key, value] of Object.entries(options.dataset)) {
        if (value !== undefined) {
          element.dataset[key] = value;
        }
      }
    }
    if (options.text !== undefined) {
      element.textContent = options.text;
    }
    if (options.on) {
      for (const [eventName, handler] of Object.entries(options.on)) {
        element.addEventListener(eventName, handler);
      }
    }
  }
  if (children.length > 0) {
    appendChildren(doc, element, children);
  }
  return element;
}
