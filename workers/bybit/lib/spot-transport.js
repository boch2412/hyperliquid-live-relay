// Public market HTTP transport. Retries and host cooldowns use the same scheduler
// as rank when scheduleApiRequest is injected; the standalone collector uses the
// equivalent two-active / 200ms-start limiter below.
const MAX_TIMER_MS = 2_147_483_647;

export class SpotTransportError extends Error {
  constructor(code, details = {}) {
    super(`Spot market request failed (${code})`);
    this.name = "SpotTransportError";
    this.code = code;
    if (Number.isInteger(details.status)) this.status = details.status;
    if (Number.isFinite(details.retryAtMs)) this.retryAtMs = details.retryAtMs;
  }
}

function failure(code, details) {
  return new SpotTransportError(code, details);
}

function positiveOption(value, fallback, minimum = 1) {
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function lowerHeaders(headers) {
  const result = {};
  if (headers && typeof headers.forEach === "function") {
    headers.forEach((value, name) => {
      result[String(name).toLowerCase()] = String(value);
    });
  } else if (headers && typeof headers.entries === "function") {
    for (const [name, value] of headers.entries()) {
      result[String(name).toLowerCase()] = String(value);
    }
  } else if (headers && typeof headers === "object") {
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== "function") result[name.toLowerCase()] = String(value);
    }
  }
  return result;
}

function exchangeFor(hostname) {
  if (hostname === "data-api.binance.vision" || hostname === "api.binance.com" ||
      /^api(?:[1-4]|-gcp)\.binance\.com$/.test(hostname)) return "binance";
  if (hostname === "api.exchange.coinbase.com") return "coinbase";
  if (hostname === "okx.com" || hostname.endsWith(".okx.com")) return "okx";
  if (hostname === "bybit.com" || hostname.endsWith(".bybit.com")) return "bybit";
  if (hostname === "api.kraken.com") return "kraken";
  return null;
}

function retryAfterAt(value, nowMs) {
  if (value == null || String(value).trim() === "") return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return nowMs + seconds * 1000;
  const dateMs = Date.parse(String(value));
  return Number.isFinite(dateMs) ? dateMs : 0;
}

function rateResetAt(headers, data, exchange, nowMs) {
  let resetAt = retryAfterAt(headers["retry-after"], nowMs);
  if (exchange === "bybit") {
    const bybitMs = Number(headers["x-bapi-limit-reset-timestamp"]);
    if (Number.isFinite(bybitMs)) resetAt = Math.max(resetAt, bybitMs);
  }
  if (exchange === "kraken" && Array.isArray(data?.error)) {
    for (const item of data.error) {
      if (typeof item !== "string") continue;
      const match = item.match(/throttled:\s*\[?(\d{10,16})(?:\.\d+)?/i);
      if (match) {
        const value = Number(match[1]);
        resetAt = Math.max(resetAt, value < 1e12 ? value * 1000 : value);
      }
    }
  }
  return Number.isFinite(resetAt) ? resetAt : 0;
}

function apiErrorKind(exchange, data) {
  if (!data || Array.isArray(data) || typeof data !== "object") return null;
  if (exchange === "okx" && Object.hasOwn(data, "code")) {
    const code = String(data.code);
    if (code === "50011" || code === "50040") return "RATE_LIMITED";
    if (code !== "0") return "API_ERROR";
  }
  if (exchange === "bybit" && Object.hasOwn(data, "retCode")) {
    if (String(data.retCode) === "10006") return "RATE_LIMITED";
    if (String(data.retCode) !== "0") return "API_ERROR";
  }
  if (exchange === "kraken" && Object.hasOwn(data, "error")) {
    if (!Array.isArray(data.error)) return "API_ERROR";
    if (data.error.some(item => typeof item === "string" && /rate limit|throttl/i.test(item))) {
      return "RATE_LIMITED";
    }
    if (data.error.length) return "API_ERROR";
  }
  if (exchange === "binance" && Object.hasOwn(data, "code") &&
      ![0, 200].includes(Number(data.code))) return "API_ERROR";
  if (exchange === "coinbase" && typeof data.message === "string") return "API_ERROR";
  return null;
}

function createScheduler({ now, setTimer, clearTimer }) {
  let active = 0;
  let nextStartAt = 0;
  let timer = null;
  const queue = [];

  function drain() {
    if (active >= 2 || !queue.length) return;
    const waitMs = nextStartAt - now();
    if (waitMs > 0) {
      if (timer == null) {
        timer = setTimer(() => {
          timer = null;
          drain();
        }, Math.min(waitMs, MAX_TIMER_MS));
      }
      return;
    }
    if (timer != null) {
      clearTimer(timer);
      timer = null;
    }
    const job = queue.shift();
    active += 1;
    nextStartAt = now() + 200;
    let running;
    try { running = Promise.resolve(job.task()); }
    catch (error) { running = Promise.reject(error); }
    running.then(job.resolve, job.reject).finally(() => {
      active -= 1;
      drain();
    });
    drain();
  }

  return task => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    drain();
  });
}

/**
 * One instance shares concurrency, host cooldowns and Kraken's 1s start interval
 * across all its calls. schedule(task) can inject rank's existing API limiter.
 * Timers may be injected with setTimer/clearTimer for deterministic tests.
 * Deadlines are absolute epoch milliseconds; timeoutMs also bounds body reads.
 */
export function createSpotTransport(options = {}) {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  const sleep = options.sleep ?? (ms => new Promise(resolve => {
    setTimer(resolve, Math.min(ms, MAX_TIMER_MS));
  }));
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const timeoutMs = positiveOption(options.timeoutMs, 8_000);
  const maxRetries = Math.min(4, Math.floor(positiveOption(options.maxRetries, 4, 0)));
  const retryBaseMs = positiveOption(options.retryBaseMs, 500, 0);
  const schedule = options.schedule ?? createScheduler({ now, setTimer, clearTimer });
  const hostCooldown = new Map();
  const hostNextStart = new Map();

  function checkDeadline(deadlineMs) {
    if (now() >= deadlineMs) throw failure("DEADLINE_EXCEEDED");
  }

  async function bounded(operation, delayMs, error, onExpire = () => {}) {
    if (!Number.isFinite(delayMs)) return operation();
    if (delayMs <= 0) throw error;
    let timer;
    const expiresAtMs = now() + delayMs;
    const expiry = new Promise((resolve, reject) => {
      function expire() {
        const remainingMs = expiresAtMs - now();
        if (remainingMs > 0) {
          timer = setTimer(expire, Math.min(remainingMs, MAX_TIMER_MS));
          return;
        }
        // Reject first: an abort listener must not replace the structured cause.
        reject(error);
        onExpire();
      }
      timer = setTimer(expire, Math.min(delayMs, MAX_TIMER_MS));
    });
    try { return await Promise.race([operation(), expiry]); }
    finally { clearTimer(timer); }
  }

  async function waitUntil(targetMs, deadlineMs) {
    if (targetMs >= deadlineMs) {
      throw failure("DEADLINE_EXCEEDED", { retryAtMs: targetMs });
    }
    while (now() < targetMs) {
      checkDeadline(deadlineMs);
      await bounded(() => sleep(targetMs - now()), deadlineMs - now(),
        failure("DEADLINE_EXCEEDED", { retryAtMs: targetMs }));
    }
    checkDeadline(deadlineMs);
  }

  async function fetchOnce(url, requestOptions, deadlineMs, exchange, onController) {
    checkDeadline(deadlineMs);
    const controller = new AbortController();
    onController(controller);
    const requestedAtMs = now();
    const remainingMs = deadlineMs - requestedAtMs;
    const expiryCode = remainingMs <= timeoutMs ? "DEADLINE_EXCEEDED" : "TIMEOUT";
    try {
      return await bounded(async () => {
        let response;
        try {
          response = await fetchImpl(url, { ...requestOptions, signal: controller.signal });
        } catch {
          throw failure(controller.signal.aborted ? expiryCode : "NETWORK_ERROR");
        }
        if (!response || !Number.isInteger(response.status)) throw failure("INVALID_RESPONSE");
        const headers = lowerHeaders(response.headers);
        const status = response.status;
        if (status < 200 || status >= 300) {
          // Do not read untrusted error bodies. In particular, a hung 429 body
          // must not prevent applying its Retry-After header.
          try { void response.body?.cancel()?.catch(() => {}); } catch { /* optional body */ }
          return { status, headers, data: null, requestedAtMs, receivedAtMs: now() };
        }
        let raw;
        try {
          if (typeof response.text !== "function") throw failure("INVALID_RESPONSE");
          raw = await response.text();
        } catch (error) {
          if (error instanceof SpotTransportError) throw error;
          throw failure(controller.signal.aborted ? expiryCode : "NETWORK_ERROR");
        }
        let data;
        try { data = JSON.parse(raw); }
        catch { throw failure("INVALID_JSON"); }
        if (data == null || typeof data !== "object") throw failure("INVALID_RESPONSE");
        checkDeadline(deadlineMs);
        return { status, headers, data, requestedAtMs, receivedAtMs: now(),
          apiError: apiErrorKind(exchange, data) };
      }, Math.min(timeoutMs, remainingMs), failure(expiryCode), () => controller.abort());
    } finally {
      onController(null);
    }
  }

  async function dispatch(url, { deadlineMs = Infinity, method = "GET", headers, body } = {}) {
    if (deadlineMs !== Infinity && !Number.isFinite(deadlineMs)) throw failure("INVALID_ARGUMENT");
    let parsed;
    try { parsed = new URL(url); }
    catch { throw failure("INVALID_URL"); }
    if (parsed.protocol !== "https:") throw failure("INVALID_URL");
    const host = parsed.hostname;
    const exchange = exchangeFor(host);
    const requestOptions = { method, ...(headers ? { headers } : {}), ...(body !== undefined ? { body } : {}) };

    for (let retry = 0; retry <= maxRetries; retry += 1) {
      let result;
      for (;;) {
        checkDeadline(deadlineMs);
        const availableAt = Math.max(hostCooldown.get(host) ?? 0, hostNextStart.get(host) ?? 0);
        if (availableAt > now()) await waitUntil(availableAt, deadlineMs);
        let cancelled = false;
        let controller = null;
        result = await bounded(() => schedule(async () => {
          if (cancelled) throw failure("DEADLINE_EXCEEDED");
          checkDeadline(deadlineMs);
          // A different request may have established a cooldown while this job
          // waited in rank's queue. Release its slot before waiting/requeueing.
          const delayedUntil = Math.max(hostCooldown.get(host) ?? 0, hostNextStart.get(host) ?? 0);
          if (delayedUntil > now()) return { delayedUntil };
          if (exchange === "kraken") hostNextStart.set(host, now() + 1_000);
          return fetchOnce(url, requestOptions, deadlineMs, exchange, value => { controller = value; });
        }), deadlineMs - now(), failure("DEADLINE_EXCEEDED"), () => {
          cancelled = true;
          controller?.abort();
        });
        if (result.delayedUntil != null) {
          await waitUntil(result.delayedUntil, deadlineMs);
          continue;
        }
        break;
      }

      const { status, data } = result;
      const resetAt = rateResetAt(result.headers, data, exchange, now());
      if (status === 403 && exchange === "bybit") {
        const retryAtMs = Math.max(now() + 600_000, resetAt, hostCooldown.get(host) ?? 0);
        hostCooldown.set(host, retryAtMs);
        throw failure("HTTP_ERROR", { status, retryAtMs });
      }
      if (status === 418) {
        const retryAtMs = Math.max(resetAt, now() + (exchange === "binance" ? 120_000 : 0));
        hostCooldown.set(host, Math.max(hostCooldown.get(host) ?? 0, retryAtMs));
        throw failure("HTTP_ERROR", { status, retryAtMs });
      }
      if (status === 429 || result.apiError === "RATE_LIMITED") {
        const retryAtMs = Math.max(now() + retryBaseMs * 2 ** retry, resetAt, hostCooldown.get(host) ?? 0);
        hostCooldown.set(host, retryAtMs);
        if (retry === maxRetries) throw failure("RATE_LIMITED", { status, retryAtMs });
        await waitUntil(retryAtMs, deadlineMs);
        continue;
      }
      if (status < 200 || status >= 300) throw failure("HTTP_ERROR", { status });
      if (result.apiError) throw failure(result.apiError, { status });
      return {
        data, headers: result.headers,
        requestedAtMs: result.requestedAtMs, receivedAtMs: result.receivedAtMs,
      };
    }
    throw failure("RATE_LIMITED");
  }

  return async function request(url, requestOptions) {
    try { return await dispatch(url, requestOptions); }
    catch (error) {
      // Custom scheduler/header implementations may also reject. Their original
      // messages can contain request URLs or credentials and must not escape.
      if (error instanceof SpotTransportError) throw error;
      throw failure("NETWORK_ERROR");
    }
  };
}
