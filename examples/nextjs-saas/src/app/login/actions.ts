"use server";

import { headers } from "next/headers";
import { protectAction, RateLimitError } from "@riddhisc/gatekeeper-sdk";
import { checkCredentials } from "@/lib/auth";
import { gatekeeper } from "@/lib/gatekeeper";

export interface LoginState {
  message: string;
}

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

function authenticate(_prev: LoginState, form: FormData): Promise<LoginState> {
  const ok = checkCredentials(field(form, "email"), field(form, "password"));
  return Promise.resolve({ message: ok ? "Welcome back!" : "Wrong email or password." });
}

const guarded = protectAction(gatekeeper, authenticate, {
  route: "/login",
  getHeaders: () => headers(),
});

export async function loginAction(prev: LoginState, form: FormData): Promise<LoginState> {
  try {
    return await guarded(prev, form);
  } catch (error) {
    if (error instanceof RateLimitError) {
      const d = error.decision;
      const what =
        d.decision === "challenge"
          ? "Please complete a verification challenge, or wait"
          : "Too many attempts. Try again";
      return { message: `${what} in ${String(error.retryAfterSeconds)}s.` };
    }
    throw error;
  }
}
