// Types for public/app/dom.js (still JavaScript): only what the TypeScript modules use.
type Child = Node | string | null | undefined | false | Child[];
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown>,
  ...kids: Child[]
): HTMLElementTagNameMap[K];
export function link(href: string, text: string): HTMLAnchorElement;
export function button(text: string, onclick: () => unknown, cls?: string): HTMLButtonElement;
export function notice(kind: "ok" | "warn" | "error", content: Child): HTMLDivElement;
export function errorNotice(error: unknown): HTMLDivElement;
export function field(label: string, input: HTMLInputElement, hint?: string): HTMLDivElement;
/** Runs an action, showing its error (or a success note) in `slot`; undefined when it failed. */
export function attempt<T>(
  slot: HTMLElement,
  action: () => Promise<T>,
  success?: string,
): Promise<T | undefined>;
