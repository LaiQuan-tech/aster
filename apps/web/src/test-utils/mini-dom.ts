/**
 * 測試用的極小 DOM（repo 沒裝 jsdom）：只做到 react-dom/client 能掛載、更新、跑 effect，讓頁面層的競態／失敗情境測得到。
 * 沒有排版、選取器、事件冒泡；要「按按鈕」就直接呼叫 propsOf(node).onClick。只給 __tests__ 用。
 */
import { act, type ReactNode } from "react";

class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  nodeValue: string | null = null;
  attrs: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  namespaceURI = "http://www.w3.org/1999/xhtml";
  constructor(public nodeType: number, public nodeName: string, public ownerDocument: MiniNode | null) {}
  get tagName() { return this.nodeName; }
  get localName() { return this.nodeName.toLowerCase(); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): MiniNode | null {
    const s = this.parentNode?.childNodes ?? [];
    return s[s.indexOf(this) + 1] ?? null;
  }
  get previousSibling(): MiniNode | null {
    const s = this.parentNode?.childNodes ?? [];
    return s[s.indexOf(this) - 1] ?? null;
  }
  get data() { return this.nodeValue ?? ""; }
  set data(v: string) { this.nodeValue = v; }
  get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: string) {
    if (this.nodeType === 3) { this.nodeValue = v; return; }
    this.childNodes.forEach((c) => (c.parentNode = null));
    this.childNodes = [];
    if (v) this.appendChild(new MiniNode(3, "#text", this.ownerDocument)).nodeValue = v;
  }
  appendChild(n: MiniNode) { return this.insertBefore(n, null); }
  insertBefore(n: MiniNode, ref: MiniNode | null) {
    n.parentNode?.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  removeChild(n: MiniNode) {
    this.childNodes.splice(this.childNodes.indexOf(n), 1);
    n.parentNode = null;
    return n;
  }
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); }
  removeAttribute(k: string) { delete this.attrs[k]; }
  hasAttribute(k: string) { return k in this.attrs; }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  addEventListener() {}
  removeEventListener() {}
  /** <select> 的選項（含 optgroup 內的）。 */
  get options(): MiniNode[] { return this.childNodes.flatMap((c) => (c.nodeName === "OPTION" ? [c] : c.options)); }
  contains(n: MiniNode | null): boolean {
    for (let p = n; p; p = p.parentNode) if (p === this) return true;
    return false;
  }
  scrollIntoView() {}
  focus() {}
}

let doc: (MiniNode & Record<string, unknown>) | null = null;

export function installMiniDom() {
  if (doc) return;
  const d = new MiniNode(9, "#document", null) as MiniNode & Record<string, unknown>;
  const el = (name: string) => new MiniNode(1, name.toUpperCase(), d);
  d.documentElement = d.appendChild(el("html"));
  d.body = (d.documentElement as MiniNode).appendChild(el("body"));
  d.createElement = el;
  d.createElementNS = (_ns: string, name: string) => el(name);
  d.createTextNode = (t: string) => Object.assign(new MiniNode(3, "#text", d), { nodeValue: t });
  d.createComment = (t: string) => Object.assign(new MiniNode(8, "#comment", d), { nodeValue: t });
  d.getElementById = () => null;
  d.visibilityState = "visible";
  d.activeElement = d.body;
  const win = {
    document: d,
    location: { href: "http://localhost/", pathname: "/", search: "", hash: "", origin: "http://localhost" },
    history: { state: null, replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    setTimeout, clearTimeout, setInterval, clearInterval,
    HTMLIFrameElement: class {}, event: undefined, getSelection: () => null,
  };
  d.defaultView = win;
  Object.assign(globalThis, { window: win, document: d, IS_REACT_ACT_ENVIRONMENT: true });
  doc = d;
}

export interface Mounted {
  container: MiniNode;
  text(): string;
  /** 所有符合的元素（深度優先）。 */
  all(match: (n: MiniNode) => boolean): MiniNode[];
  rerender(ui: ReactNode): Promise<void>;
  unmount(): Promise<void>;
}

export async function mount(ui: ReactNode): Promise<Mounted> {
  installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = (doc!.body as MiniNode).appendChild(new MiniNode(1, "DIV", doc));
  const root = createRoot(container as unknown as Element);
  // 多等一個 macrotask：頁面的載入常是好幾層 promise，回來的時候要已經畫好。
  await act(async () => {
    root.render(ui);
    await new Promise((r) => setTimeout(r, 0));
  });
  const walk = (n: MiniNode): MiniNode[] => [n, ...n.childNodes.flatMap(walk)];
  return {
    container,
    text: () => container.textContent,
    all: (match) => walk(container).filter((n) => n.nodeType === 1 && match(n)),
    rerender: (next) => act(async () => root.render(next)),
    unmount: () => act(async () => root.unmount()),
  };
}

/** React 掛在節點上的 props（拿來呼叫 onClick／onChange）。 */
export function propsOf(node: MiniNode): Record<string, (...args: unknown[]) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, never>)[key] : {};
}

/** 可以由測試決定何時回來的 Promise。 */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
