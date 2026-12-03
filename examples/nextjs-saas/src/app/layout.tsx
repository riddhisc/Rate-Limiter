import type { ReactNode } from "react";

export const metadata = { title: "Acme AI (Gatekeeper demo)" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{ fontFamily: "system-ui", maxWidth: 560, margin: "3rem auto", padding: "0 1rem" }}
      >
        {children}
      </body>
    </html>
  );
}
