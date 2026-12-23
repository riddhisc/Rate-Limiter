import { mount, setUnmount } from "/app/layout.js";
import { render, type VNode } from "preact";
import { AuthScreen } from "./auth.js";
import { ForgotScreen, ResetScreen, VerifyScreen } from "./recovery.js";

/** Mounts a Preact screen inside #app via layout.ts, registering unmount for the next navigation. */
function mountPreact(view: VNode): void {
  const host = document.createElement("div");
  mount(host);
  render(view, host);
  setUnmount(() => render(null, host));
}

export function authPage(mode: "login" | "signup", demoOn: boolean): void {
  mountPreact(<AuthScreen key={mode} mode={mode} demoOn={demoOn} />);
}

export function forgotPage(): void {
  mountPreact(<ForgotScreen />);
}

export function resetPage(token: string): void {
  mountPreact(<ResetScreen key={token} token={token} />);
}

export function verifyPage(token: string): void {
  mountPreact(<VerifyScreen key={token} token={token} />);
}
