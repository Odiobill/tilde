export type FakeEventListener = (event: FakeEvent) => void;

export interface FakeEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
}

export class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  propagationStopped = false;

  constructor(type: string, init?: FakeEventInit) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
  }

  preventDefault(): void {
    if (this.cancelable) {
      this.defaultPrevented = true;
    }
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }
}

function camelToDataAttr(key: string): string {
  return `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
}

function dataAttrToCamel(attr: string): string {
  return attr
    .slice('data-'.length)
    .replace(/-([a-z])/g, (_match, ch: string) => ch.toUpperCase());
}

export abstract class FakeNode {
  abstract readonly nodeType: number;
  parentNode: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];
  readonly ownerDocument: FakeDocument | null;
  private readonly listeners = new Map<string, FakeEventListener[]>();

  constructor(ownerDocument: FakeDocument | null) {
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.nodeType === 11) {
      const moved = [...child.childNodes];
      child.childNodes.length = 0;
      for (const node of moved) {
        node.parentNode = null;
        this.appendChild(node);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(newNode: T, refNode: FakeNode | null): T {
    if (refNode === null) {
      return this.appendChild(newNode);
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) {
      throw new Error('Reference node is not a child of this node');
    }
    if (newNode.nodeType === 11) {
      const moved = [...newNode.childNodes];
      newNode.childNodes.length = 0;
      for (const node of moved) {
        node.parentNode = null;
        this.insertBefore(node, refNode);
      }
      return newNode;
    }
    if (newNode.parentNode) {
      newNode.parentNode.removeChild(newNode);
    }
    newNode.parentNode = this;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) {
      throw new Error('Node is not a child of this node');
    }
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  replaceChildren(...nodes: Array<FakeNode | string>): void {
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes.length = 0;
    for (const node of nodes) {
      if (typeof node === 'string') {
        if (!this.ownerDocument) {
          throw new Error('Cannot convert string child without ownerDocument');
        }
        this.appendChild(this.ownerDocument.createTextNode(node));
      } else {
        this.appendChild(node);
      }
    }
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string | null) {
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes.length = 0;
    if (value !== null && value !== '') {
      const text = new FakeTextNode(this.ownerDocument, String(value));
      text.parentNode = this;
      this.childNodes.push(text);
    }
  }

  addEventListener(type: string, listener: FakeEventListener): void {
    const existing = this.listeners.get(type);
    if (existing) {
      existing.push(listener);
    } else {
      this.listeners.set(type, [listener]);
    }
  }

  removeEventListener(type: string, listener: FakeEventListener): void {
    const existing = this.listeners.get(type);
    if (!existing) {
      return;
    }
    const idx = existing.indexOf(listener);
    if (idx !== -1) {
      existing.splice(idx, 1);
    }
  }

  dispatchEvent(event: FakeEvent | string): boolean {
    const evt = typeof event === 'string' ? new FakeEvent(event, { bubbles: true }) : event;
    if (evt.target === null) {
      evt.target = this;
    }
    let current: FakeNode | null = this;
    while (current) {
      evt.currentTarget = current;
      const list = current.listeners.get(evt.type);
      if (list) {
        for (const listener of [...list]) {
          listener(evt);
        }
      }
      if (!evt.bubbles || evt.propagationStopped) {
        break;
      }
      current = current.parentNode;
    }
    evt.currentTarget = null;
    return !evt.defaultPrevented;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSimpleSelector(child, selector)) {
            matches.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) {
    return false;
  }
  const attrMatch = /^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(trimmed);
  if (attrMatch) {
    const [, tag, attr, expected] = attrMatch;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) {
      return false;
    }
    const actual = el.getAttribute(attr!);
    if (actual === null) {
      return false;
    }
    return expected === undefined ? true : actual === expected;
  }
  if (trimmed.startsWith('#')) {
    return el.getAttribute('id') === trimmed.slice(1);
  }
  if (trimmed.startsWith('.')) {
    return el.classList.contains(trimmed.slice(1));
  }
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

export class FakeTextNode extends FakeNode {
  readonly nodeType = 3;
  data: string;

  constructor(ownerDocument: FakeDocument | null, data: string) {
    super(ownerDocument);
    this.data = data;
  }

  override get textContent(): string {
    return this.data;
  }

  override set textContent(value: string | null) {
    this.data = value === null ? '' : String(value);
  }
}

export class FakeDocumentFragment extends FakeNode {
  readonly nodeType = 11;
}

class FakeClassList {
  private readonly element: FakeElement;

  constructor(element: FakeElement) {
    this.element = element;
  }

  private tokens(): string[] {
    const raw = this.element.getAttribute('class') ?? '';
    return raw
      .split(/\s+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }

  private write(tokens: string[]): void {
    this.element.setAttribute('class', tokens.join(' '));
  }

  add(...names: string[]): void {
    const set = new Set(this.tokens());
    for (const name of names) {
      if (name.length > 0) {
        set.add(name);
      }
    }
    this.write([...set]);
  }

  remove(...names: string[]): void {
    const removeSet = new Set(names);
    this.write(this.tokens().filter((token) => !removeSet.has(token)));
  }

  toggle(name: string, force?: boolean): boolean {
    const has = this.contains(name);
    const shouldAdd = force ?? !has;
    if (shouldAdd && !has) {
      this.add(name);
    } else if (!shouldAdd && has) {
      this.remove(name);
    }
    return shouldAdd;
  }

  contains(name: string): boolean {
    return this.tokens().includes(name);
  }
}

export class FakeElement extends FakeNode {
  readonly nodeType = 1;
  readonly tagName: string;
  private readonly attributes = new Map<string, string>();
  readonly classList: FakeClassList;
  readonly dataset: Record<string, string | undefined>;
  value = '';
  checked = false;
  disabled = false;

  constructor(ownerDocument: FakeDocument | null, tagName: string) {
    super(ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.classList = new FakeClassList(this);
    this.dataset = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== 'string') {
            return undefined;
          }
          return this.attributes.get(camelToDataAttr(prop)) ?? undefined;
        },
        set: (_target, prop, value) => {
          if (typeof prop !== 'string') {
            return false;
          }
          const attr = camelToDataAttr(prop);
          if (value === undefined) {
            this.attributes.delete(attr);
          } else {
            this.attributes.set(attr, String(value));
          }
          return true;
        },
        deleteProperty: (_target, prop) => {
          if (typeof prop !== 'string') {
            return false;
          }
          this.attributes.delete(camelToDataAttr(prop));
          return true;
        },
        ownKeys: () => {
          const keys: string[] = [];
          for (const attr of this.attributes.keys()) {
            if (attr.startsWith('data-')) {
              keys.push(dataAttrToCamel(attr));
            }
          }
          return keys;
        },
        getOwnPropertyDescriptor: (_target, prop) => {
          if (typeof prop !== 'string') {
            return undefined;
          }
          const attr = camelToDataAttr(prop);
          if (!this.attributes.has(attr)) {
            return undefined;
          }
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: this.attributes.get(attr),
          };
        },
      },
    );
  }

  get innerHTML(): string {
    throw new Error('Unsafe DOM API innerHTML is forbidden');
  }

  set innerHTML(_value: string) {
    throw new Error('Unsafe DOM API innerHTML is forbidden');
  }

  get outerHTML(): string {
    throw new Error('Unsafe DOM API outerHTML is forbidden');
  }

  set outerHTML(_value: string) {
    throw new Error('Unsafe DOM API outerHTML is forbidden');
  }

  insertAdjacentHTML(_position: string, _text: string): never {
    throw new Error('Unsafe DOM API insertAdjacentHTML is forbidden');
  }

  get className(): string {
    return this.getAttribute('class') ?? '';
  }

  set className(value: string) {
    this.setAttribute('class', value);
  }

  get id(): string {
    return this.getAttribute('id') ?? '';
  }

  set id(value: string) {
    this.setAttribute('id', value);
  }

  get href(): string {
    return this.getAttribute('href') ?? '';
  }

  set href(value: string) {
    this.setAttribute('href', value);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }
}

export class FakeDocument extends FakeNode {
  readonly nodeType = 9;
  readonly documentElement: FakeElement;
  readonly body: FakeElement;

  constructor() {
    super(null);
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(this, tagName);
  }

  createTextNode(data: string): FakeTextNode {
    return new FakeTextNode(this, data);
  }

  createDocumentFragment(): FakeDocumentFragment {
    return new FakeDocumentFragment(this);
  }

  getElementById(id: string): FakeElement | null {
    return this.querySelector(`#${id}`);
  }

  asDocument(): Document {
    return this as unknown as Document;
  }
}

export function createFakeDocument(): FakeDocument {
  return new FakeDocument();
}
