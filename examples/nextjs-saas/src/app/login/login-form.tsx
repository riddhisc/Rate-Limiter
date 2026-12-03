"use client";

import { useActionState } from "react";
import { loginAction, type LoginState } from "./actions";

export function LoginForm() {
  const [state, action, pending] = useActionState<LoginState, FormData>(loginAction, {
    message: "",
  });
  return (
    <form action={action} style={{ display: "grid", gap: 8 }}>
      <input name="email" placeholder="email" defaultValue="demo@example.com" />
      <input name="password" type="password" placeholder="password" />
      <button disabled={pending}>Sign in</button>
      <p role="status">{state.message}</p>
    </form>
  );
}
