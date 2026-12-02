import { createHash } from "node:crypto";
import type { AlgorithmKind } from "./types.js";
import { QUOTA_GRACE_MS } from "./types.js";

/**
 * One script per algorithm, one Redis round trip per check.
 *
 * KEYS: 1 state, 2 ban, 3 violations, 4 quota (all share one hash tag)
 * ARGV: 1 cost, 2 limit, 3 windowMs, 4 burst, 5 quotaLimit (0 = none), 6 quotaResetsAtMs,
 *       7 challengeAfter, 8 banAfter, 9 decayMs, 10 banLadder csv, 11 leaseId, 12 leaseTtlMs,
 *       13 nowMs (test-clock variant only)
 * Returns: {decisionCode, reasonCode, limit, remaining, resetMs, retryAfterMs, violations, banUntilMs, quotaUsed}
 *
 * All correctness depends on stored timestamps, never on TTLs. TTLs are garbage collection only,
 * which is what lets the test-clock variant run the same logic on a fake clock.
 */
export type ClockMode = "redis" | "argv";

const PRELUDE = (clock: ClockMode): string => `
local function fmt(n) return string.format('%.17g', n) end
local function int(n) return string.format('%.0f', n) end
local cost = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local windowMs = tonumber(ARGV[3])
local burst = tonumber(ARGV[4])
local quotaLimit = tonumber(ARGV[5])
local quotaResetsAt = tonumber(ARGV[6])
local challengeAfter = tonumber(ARGV[7])
local banAfter = tonumber(ARGV[8])
local decayMs = tonumber(ARGV[9])
local ladder = {}
for v in string.gmatch(ARGV[10], '[^,]+') do ladder[#ladder + 1] = tonumber(v) end
local leaseId = ARGV[11]
local leaseTtlMs = tonumber(ARGV[12])
local KEY_STATE, KEY_BAN, KEY_VIOL, KEY_QUOTA = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
${
  clock === "redis"
    ? `local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local function gc(key, ms) redis.call('PEXPIRE', key, int(ms)) end
local function gc_at(key, ms) redis.call('PEXPIREAT', key, int(ms)) end`
    : `local now = tonumber(ARGV[13])
local function gc(key, ms) end
local function gc_at(key, ms) end`
}
`;

const ALGORITHMS: Record<AlgorithmKind, string> = {
  fixed_window: `
local function algo()
  local idx = math.floor(now / windowMs)
  local st = redis.call('HMGET', KEY_STATE, 'w', 'c')
  local w = tonumber(st[1])
  local c = tonumber(st[2])
  if w ~= idx then c = 0 end
  local resetMs = (idx + 1) * windowMs - now
  if c + cost <= limit then
    c = c + cost
    redis.call('HSET', KEY_STATE, 'w', int(idx), 'c', int(c))
    gc(KEY_STATE, windowMs * 2)
    return 1, limit - c, resetMs, 0
  end
  return 0, math.max(0, limit - c), resetMs, resetMs
end`,
  sliding_window_counter: `
local function algo()
  local idx = math.floor(now / windowMs)
  local st = redis.call('HMGET', KEY_STATE, 'w', 'c', 'p')
  local w = tonumber(st[1])
  local c = tonumber(st[2])
  local p = tonumber(st[3])
  if w == nil then
    w = idx; c = 0; p = 0
  elseif idx == w + 1 then
    p = c; c = 0; w = idx
  elseif idx > w + 1 then
    p = 0; c = 0; w = idx
  end
  local elapsed = now - idx * windowMs
  local weight = 1 - elapsed / windowMs
  local est = p * weight + c
  local windowEnd = (idx + 1) * windowMs - now
  if est + cost <= limit then
    c = c + cost
    est = est + cost
    redis.call('HSET', KEY_STATE, 'w', int(w), 'c', int(c), 'p', int(p))
    gc(KEY_STATE, windowMs * 2)
    return 1, math.floor(limit - est), windowEnd, 0
  end
  local retry = windowEnd
  if p > 0 then
    local t = windowMs * (1 - (limit - c - cost) / p) - elapsed
    retry = math.min(math.max(math.ceil(t), 1), windowEnd)
  end
  return 0, math.max(0, math.floor(limit - est)), windowEnd, retry
end`,
  token_bucket: `
local function algo()
  local cap = limit + burst
  local rate = limit / windowMs
  local st = redis.call('HMGET', KEY_STATE, 't', 'ts')
  local tokens = tonumber(st[1])
  local ts = tonumber(st[2])
  if tokens == nil then tokens = cap; ts = now end
  local elapsed = math.max(0, now - ts)
  tokens = math.min(cap, tokens + elapsed * rate)
  if tokens >= cost then
    tokens = tokens - cost
    redis.call('HSET', KEY_STATE, 't', fmt(tokens), 'ts', int(now))
    gc(KEY_STATE, math.ceil(cap / rate) + 1000)
    return 1, math.floor(tokens), math.ceil((cap - tokens) / rate), 0
  end
  return 0, math.floor(tokens), math.ceil((cap - tokens) / rate), math.ceil((cost - tokens) / rate)
end`,
  concurrency: `
local function algo()
  redis.call('ZREMRANGEBYSCORE', KEY_STATE, '-inf', int(now))
  local count = redis.call('ZCARD', KEY_STATE)
  if count < limit then
    redis.call('ZADD', KEY_STATE, int(now + leaseTtlMs), leaseId)
    gc(KEY_STATE, leaseTtlMs)
    return 1, limit - count - 1, leaseTtlMs, 0
  end
  local first = redis.call('ZRANGE', KEY_STATE, 0, 0, 'WITHSCORES')
  local retry = math.max(1, tonumber(first[2]) - now)
  return 0, 0, retry, retry
end`,
};

const MAIN = `
local banRaw = redis.call('GET', KEY_BAN)
local banUntil = 0
if banRaw then banUntil = tonumber(banRaw) end
if banUntil > now then
  local n = tonumber(redis.call('HGET', KEY_VIOL, 'n') or '0')
  local wait = banUntil - now
  return {2, 3, limit, 0, wait, wait, n, banUntil, 0}
end

local quotaUsed = 0
if quotaLimit > 0 then
  quotaUsed = tonumber(redis.call('GET', KEY_QUOTA) or '0')
  if quotaUsed + cost > quotaLimit then
    local untilReset = math.max(1, quotaResetsAt - now)
    return {2, 2, quotaLimit, math.max(0, quotaLimit - quotaUsed), untilReset, untilReset, 0, 0, quotaUsed}
  end
end

local allowed, remaining, resetMs, retryMs = algo()
if allowed == 1 then
  if quotaLimit > 0 then
    quotaUsed = redis.call('INCRBY', KEY_QUOTA, cost)
    gc_at(KEY_QUOTA, quotaResetsAt + ${QUOTA_GRACE_MS})
  end
  return {1, 0, limit, remaining, resetMs, 0, 0, 0, quotaUsed}
end

local v = redis.call('HMGET', KEY_VIOL, 'n', 't')
local n = tonumber(v[1]) or 0
local lastT = tonumber(v[2]) or 0
if n > 0 and now - lastT > decayMs then n = 0 end
n = n + 1
local lastAt = now
local decision, reason, banUntilOut = 2, 1, 0
if banAfter > 0 and n >= banAfter then
  local idx = math.min(n - banAfter + 1, #ladder)
  local banMs = ladder[idx]
  banUntilOut = now + banMs
  redis.call('SET', KEY_BAN, int(banUntilOut))
  gc(KEY_BAN, banMs)
  lastAt = banUntilOut
  reason = 3
  resetMs = banMs
  retryMs = banMs
elseif challengeAfter > 0 and n >= challengeAfter then
  decision = 3
  reason = 4
end
redis.call('HSET', KEY_VIOL, 'n', int(n), 't', int(lastAt))
gc(KEY_VIOL, decayMs + (lastAt - now))
return {decision, reason, limit, remaining, resetMs, retryMs, n, banUntilOut, quotaUsed}
`;

export function buildScript(kind: AlgorithmKind, clock: ClockMode): string {
  return `${PRELUDE(clock)}${ALGORITHMS[kind]}\n${MAIN}`;
}

export const RELEASE_SCRIPT = `return redis.call('ZREM', KEYS[1], ARGV[1])`;

export function sha1(source: string): string {
  return createHash("sha1").update(source).digest("hex");
}
