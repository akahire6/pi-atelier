// HTTP(S) GET with SSRF protection, for `web_fetch` (docs/design/services.md 5.4 and 5.9).
//
// For every hop (the first request and each redirect, at most 5):
//   1. only http and https,
//   2. resolve the host name ourselves and check EVERY returned address with `isPrivateAddress`,
//   3. connect to exactly the addresses that were checked (a `lookup` override pins them, so a DNS
//      answer that changes between the check and the connection — DNS rebinding — cannot redirect us),
// with an overall deadline of 15 s and a 5 MB cap on the decoded body.
//
// Redirects are followed only within the origin the call asked for. A redirect to another origin is not
// followed: the result carries the target (`redirectTo`) so the model can call `web_fetch` with it, and that
// new call goes through the host's approval gate like any other URL (a public page that redirects to
// 127.0.0.1 must not skip the question the user would get for 127.0.0.1).
//
// Private and local destinations follow `allowLocalFetch`:
//   never   refused (default)
//   always  allowed
//   ask     allowed only when the host NAME already looks local (`isPrivateHost`): the host's approval
//           gate has asked the user about exactly those URLs. A public-looking name that resolves to a
//           private address was never shown to the user as local, so it is refused.
// The configured SearXNG origin is allowed on the first hop only (the URL the gate saw).

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { isPrivateHost } from "@shared/approval";
import { isIpLiteral, isLocalHostname, isPrivateAddress, type LocalFetchPolicy, WEB_LIMITS } from "@shared/web";
import { abortError, WebToolError } from "./errors";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = async (hostname) => {
  const answers = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

export interface SafeFetchOptions {
  localPolicy: LocalFetchPolicy;
  /** Origins (`scheme://host:port`) that may be private whatever the policy says (the SearXNG base). */
  exemptOrigins?: readonly string[];
  /** Cancels the fetch (the tool call was aborted). */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  resolve?: Resolver;
  /**
   * Test hook: the address to actually connect to for a checked address. Production code never sets it,
   * so the connection always goes to the address that was checked.
   */
  connectAddress?: (checked: string) => string;
  userAgent?: string;
}

export interface FetchedResponse {
  /** The URL that was asked for. */
  url: string;
  /** The URL after redirects (the last URL requested). */
  finalUrl: string;
  status: number;
  contentType: string;
  body: Buffer;
  redirects: number;
  /**
   * Set when the server redirected to another origin. That target was NOT requested: `body` is empty and the
   * caller should tell the model to fetch it with a new call.
   */
  redirectTo?: string;
}

const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; PiAtelier-WebFetch/1.0)";
const ACCEPT = "text/html,application/xhtml+xml,text/plain;q=0.9,text/*;q=0.8,application/json;q=0.7,*/*;q=0.5";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function bareHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/** Parses a URL for fetching. Throws `invalid-url` or `blocked-scheme`. */
export function parseFetchUrl(raw: string, base?: string): URL {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw.trim()) : new URL(raw.trim(), base);
  } catch {
    throw new WebToolError("invalid-url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebToolError("blocked-scheme");
  if (url.hostname === "") throw new WebToolError("invalid-url");
  return url;
}

function privateAllowed(url: URL, options: SafeFetchOptions, firstHop: boolean): boolean {
  if (firstHop && options.exemptOrigins?.includes(url.origin)) return true;
  switch (options.localPolicy) {
    case "always":
      return true;
    case "ask":
      return isPrivateHost(bareHost(url.hostname));
    default:
      return false;
  }
}

/**
 * Resolves the destination and checks every address. Returns the addresses to connect to.
 * Throws `blocked-private` or `network`. `firstHop` is false for a redirect target: `exemptOrigins` then
 * no longer applies.
 */
export async function checkDestination(
  url: URL,
  options: SafeFetchOptions,
  firstHop = true,
): Promise<ResolvedAddress[]> {
  const host = bareHost(url.hostname);
  let addresses: ResolvedAddress[];
  if (isIpLiteral(host)) {
    addresses = [{ address: host, family: host.includes(":") ? 6 : 4 }];
  } else {
    // A name that always means this machine is refused before any lookup when local access is off.
    if (isLocalHostname(host) && !privateAllowed(url, options, firstHop)) throw new WebToolError("blocked-private");
    try {
      addresses = await (options.resolve ?? systemResolver)(host);
    } catch {
      throw new WebToolError("network");
    }
  }
  if (addresses.length === 0) throw new WebToolError("network");
  const anyPrivate = isLocalHostname(host) || addresses.some((entry) => isPrivateAddress(entry.address));
  if (anyPrivate && !privateAllowed(url, options, firstHop)) throw new WebToolError("blocked-private");
  return addresses;
}

function pinnedLookup(addresses: ResolvedAddress[], connectAddress?: (checked: string) => string): LookupFunction {
  const list = addresses.map((entry) => ({
    address: connectAddress ? connectAddress(entry.address) : entry.address,
    family: entry.family,
  }));
  return (_hostname, options, callback) => {
    const first = list[0] as { address: string; family: number };
    if ((options as { all?: boolean }).all) callback(null, list);
    else callback(null, first.address, first.family);
  };
}

function requestOnce(
  url: URL,
  addresses: ResolvedAddress[],
  signal: AbortSignal,
  options: SafeFetchOptions,
): Promise<http.IncomingMessage> {
  const host = bareHost(url.hostname);
  const literal = isIpLiteral(host);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: literal && options.connectAddress ? options.connectAddress(host) : host,
        ...(url.port ? { port: Number(url.port) } : {}),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
        signal,
        headers: {
          Host: url.host,
          "User-Agent": options.userAgent ?? DEFAULT_USER_AGENT,
          Accept: ACCEPT,
          "Accept-Encoding": "gzip, deflate, br",
          "Accept-Language": "en;q=0.9, *;q=0.5",
        },
        ...(literal ? {} : { lookup: pinnedLookup(addresses, options.connectAddress) }),
      },
      resolve,
    );
    request.on("error", reject);
    request.end();
  });
}

function decoderFor(encoding: string | undefined): NodeJS.ReadWriteStream | undefined {
  switch ((encoding ?? "").trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return undefined;
  }
}

async function readBody(response: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.destroy();
    throw new WebToolError("too-large");
  }
  const decoder = decoderFor(response.headers["content-encoding"]);
  const stream: Readable = decoder ? (response.pipe(decoder) as unknown as Readable) : response;
  if (decoder) response.on("error", (error) => (decoder as unknown as Readable).destroy(error));
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      response.destroy();
      if (decoder) (decoder as unknown as Readable).destroy();
      throw new WebToolError("too-large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

/**
 * Fetches `rawUrl` with the protections described at the top of this file. Throws `WebToolError` for every
 * model-facing failure (including HTTP 4xx/5xx) and an `AbortError` when `options.signal` aborts.
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions): Promise<FetchedResponse> {
  const timeoutMs = options.timeoutMs ?? WEB_LIMITS.fetchTimeoutMs;
  const maxBytes = options.maxBytes ?? WEB_LIMITS.maxBodyBytes;
  const maxRedirects = options.maxRedirects ?? WEB_LIMITS.maxRedirects;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;

  const fail = (error: unknown): never => {
    if (options.signal?.aborted) throw abortError();
    if (error instanceof WebToolError) throw error;
    if (deadline.aborted) throw new WebToolError("timeout");
    throw new WebToolError("network");
  };

  let url = parseFetchUrl(rawUrl);
  const original = url.href;
  for (let redirects = 0; ; redirects++) {
    let response: http.IncomingMessage;
    try {
      const addresses = await checkDestination(url, options, redirects === 0);
      if (signal.aborted) throw abortError();
      response = await requestOnce(url, addresses, signal, options);
    } catch (error) {
      return fail(error);
    }

    const status = response.statusCode ?? 0;
    const location = headerValue(response.headers.location);
    if (REDIRECT_STATUSES.has(status) && location !== "") {
      response.resume();
      if (redirects >= maxRedirects) throw new WebToolError("too-many-redirects");
      let next: URL;
      try {
        next = parseFetchUrl(location, url.href);
      } catch (error) {
        return fail(error);
      }
      if (next.origin !== url.origin) {
        // Another origin: not requested here (see the top of this file).
        return {
          url: original,
          finalUrl: url.href,
          status,
          contentType: "",
          body: Buffer.alloc(0),
          redirects,
          redirectTo: next.href,
        };
      }
      url = next;
      continue;
    }
    if (status >= 400 || status < 200) {
      response.destroy();
      throw status === 403 ? new WebToolError("http-403") : new WebToolError("http-error", { status });
    }

    let body: Buffer;
    try {
      body = await readBody(response, maxBytes);
    } catch (error) {
      return fail(error);
    }
    return {
      url: original,
      finalUrl: url.href,
      status,
      contentType: headerValue(response.headers["content-type"]),
      body,
      redirects,
    };
  }
}
