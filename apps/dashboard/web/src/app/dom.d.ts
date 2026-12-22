// Types for public/app/dom.js (still JavaScript): only what the TypeScript modules use.
type Child = Node | string | null | undefined | false | Child[];
export function h(tag: string, props?: Record<string, unknown>, ...kids: Child[]): HTMLElement;
export function link(href: string, text: string): HTMLElement;
export function errorNotice(error: unknown): HTMLElement;
