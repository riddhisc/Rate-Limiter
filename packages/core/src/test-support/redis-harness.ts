import { RespClient } from "./resp-client.js";

export interface RedisHarness {
  readonly host: string;
  readonly port: number;
  stop(): Promise<void>;
}

interface TestcontainersModule {
  GenericContainer: new (image: string) => {
    withExposedPorts(port: number): unknown;
    start(): Promise<{
      getHost(): string;
      getMappedPort(port: number): number;
      stop(): Promise<void>;
    }>;
  };
}

/**
 * Uses REDIS_URL (host:port or redis://host:port) when set, otherwise starts a real Redis 7 with
 * Testcontainers. Integration tests therefore always run against real Redis, never a mock.
 */
export async function startRedis(): Promise<RedisHarness> {
  const url = process.env.REDIS_URL;
  if (url !== undefined && url !== "") {
    const u = new URL(url.includes("://") ? url : `redis://${url}`);
    return { host: u.hostname, port: Number(u.port || 6379), stop: () => Promise.resolve() };
  }
  const specifier = "testcontainers";
  const mod = (await import(specifier)) as unknown as TestcontainersModule;
  const container = new mod.GenericContainer("redis:7-alpine");
  const started = await (container.withExposedPorts(6379) as typeof container).start();
  return { host: started.getHost(), port: started.getMappedPort(6379), stop: () => started.stop() };
}

export async function connect(h: RedisHarness): Promise<RespClient> {
  return RespClient.connect(h.host, h.port);
}
