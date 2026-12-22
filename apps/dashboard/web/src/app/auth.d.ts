// Types for public/app/auth.js (still JavaScript): only what the TypeScript modules use.
export function authPage(mode: "login" | "signup", demoOn: boolean): void;
export function forgotPage(): void;
export function resetPage(token: string): void;
export function verifyPage(token: string): Promise<void>;
