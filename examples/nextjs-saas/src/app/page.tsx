export default function Home() {
  return (
    <main>
      <h1>Acme AI</h1>
      <p>A demo SaaS protected by Gatekeeper.</p>
      <ul>
        <li>
          <a href="/login">Login page</a> (rate limited, escalates to challenge then ban)
        </li>
        <li>
          <code>POST /api/ai/chat</code> a paid-style AI endpoint (token bucket + monthly quota)
        </li>
        <li>
          <code>GET /api/public/status</code> guarded by Next.js middleware
        </li>
      </ul>
    </main>
  );
}
