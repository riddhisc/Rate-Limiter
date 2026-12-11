export interface Mail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Prints each email to the log. Only for development: the links in it are live. */
export class ConsoleMailer implements Mailer {
  constructor(
    private readonly print: (line: string) => void = (line) => {
      console.log(line);
    },
  ) {}

  send(mail: Mail): Promise<void> {
    this.print(
      `\n--- email (console mode, nothing is sent) ---\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n---`,
    );
    return Promise.resolve();
  }
}

export interface ResendOptions {
  readonly apiKey: string;
  /** For example "Gatekeeper <no-reply@your-domain.com>". The domain must be verified in Resend. */
  readonly from: string;
  readonly fetch?: typeof fetch;
  readonly endpoint?: string;
}

/** Sends through the Resend HTTP API. */
export class ResendMailer implements Mailer {
  private readonly fetchFn: typeof fetch;
  private readonly endpoint: string;

  constructor(private readonly options: ResendOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.endpoint = options.endpoint ?? "https://api.resend.com/emails";
  }

  async send(mail: Mail): Promise<void> {
    const response = await this.fetchFn(this.endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: this.options.from,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // Never include the request or response body in the error: it holds the address and the link.
    if (!response.ok) throw new Error(`Resend refused the email (HTTP ${String(response.status)})`);
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** Production includes Render, which sets RENDER=true, in case NODE_ENV was left out. */
export const isProduction = (env: Env): boolean =>
  env.NODE_ENV === "production" || env.RENDER === "true";

/**
 * Resend when RESEND_API_KEY is set. Otherwise the console mailer, but never in production:
 * there the server must not start without a key, or reset links would end up in the logs.
 */
export function createMailer(env: Env, deps: { fetch?: typeof fetch } = {}): Mailer {
  const apiKey = (env.RESEND_API_KEY ?? "").trim();
  if (apiKey !== "") {
    const from = (env.EMAIL_FROM ?? "").trim();
    if (from === "") throw new Error("EMAIL_FROM is required when RESEND_API_KEY is set");
    return new ResendMailer({
      apiKey,
      from,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    });
  }
  if (isProduction(env))
    throw new Error(
      "RESEND_API_KEY is required in production: the server will not start without it",
    );
  return new ConsoleMailer();
}
