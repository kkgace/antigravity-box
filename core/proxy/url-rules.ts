/**
 * 代理感知网络层 — 手动代理 URL 校验/脱敏与绕行规则（bypass）。
 *
 * 拆分自原 `core/proxy.ts`（按职责拆分，详见 core/proxy.ts 顶部门面说明）。
 */

import * as net from 'node:net';
import { bt } from '../i18n.js';

const DISALLOWED_BARE_SCHEMES = /^(?:javascript|vbscript|data|file|ftp|mailto|socks|socks4|socks4a|socks5|ws|wss|about|blob):/i;

/**
 * Normalize and validate a manual proxy URL.
 * Accepts `http://host:port`, `https://host:port`, or bare `host:port` (normalized to `http://host:port`).
 * Rejects unsupported schemes, missing/invalid ports, empty hosts, paths, queries, and control chars.
 */
export function normalizeManualProxyUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error(bt('proxy.err.url_must_be_string'));
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(bt('proxy.err.url_empty'));
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(bt('proxy.err.url_invalid_chars'));
  }

  let candidate: string;
  if (trimmed.includes('://')) {
    const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!schemeMatch || !schemeMatch[1]) {
      throw new Error(bt('proxy.err.url_invalid'));
    }
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      throw new Error(bt('proxy.err.unsupported_scheme_named', { scheme }));
    }
    candidate = trimmed;
  } else {
    if (DISALLOWED_BARE_SCHEMES.test(trimmed)) {
      throw new Error(bt('proxy.err.unsupported_scheme'));
    }
    candidate = `http://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(bt('proxy.err.url_invalid'));
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(bt('proxy.err.unsupported_scheme'));
  }
  if (!parsed.hostname) {
    throw new Error(bt('proxy.err.missing_host'));
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(bt('proxy.err.disallowed_path_query_fragment'));
  }

  // Verify explicit numeric port in raw authority (also handles default ports :80 and :443).
  const afterScheme = candidate.slice(candidate.indexOf('://') + 3);
  const authority = afterScheme.split('/')[0] ?? '';
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const portMatch = hostPort.startsWith('[')
    ? hostPort.match(/^\[[^\]]+\]:(\d+)$/)
    : hostPort.match(/^([^:]+):(\d+)$/);

  if (!portMatch) {
    throw new Error(bt('proxy.err.missing_port'));
  }
  const rawHostPart = hostPort.startsWith('[') ? hostPort.slice(0, hostPort.lastIndexOf(':')) : portMatch[1];
  const rawPortPart = hostPort.startsWith('[') ? portMatch[1] : portMatch[2];
  if (!rawHostPart || !rawPortPart) {
    throw new Error(bt('proxy.err.invalid_host_port'));
  }

  const portNum = Number.parseInt(rawPortPart, 10);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(bt('proxy.err.invalid_port'));
  }

  const authPrefix = parsed.username || parsed.password
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return `${parsed.protocol}//${authPrefix}${parsed.hostname}:${portNum}`;
}

/**
 * Redact embedded credentials (username/password) and strip query/fragment/path suffixes from a proxy URL
 * before exposing it over IPC responses, CLI output, or diagnostics.
 */
export function redactProxyUrl(raw: string | null): string | null {
  if (raw === null || raw === '') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;

  const schemeIdx = trimmed.indexOf('://');
  const hasScheme = schemeIdx >= 0;
  const rawScheme = hasScheme ? trimmed.slice(0, schemeIdx) : '';
  const schemePrefix = hasScheme ? `${rawScheme.toLowerCase()}://` : '';
  const rest = hasScheme ? trimmed.slice(schemeIdx + 3) : trimmed;

  const delimIdx = rest.search(/[/?#]/);
  const authority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx < 0) {
    if (delimIdx < 0) return trimmed === raw ? raw : trimmed;
    return hasScheme ? `${schemePrefix}${authority}` : authority;
  }
  if (atIdx === 0) {
    return `${schemePrefix}${authority}`;
  }

  const userInfo = authority.slice(0, atIdx);
  const hostPort = authority.slice(atIdx + 1);
  const colonIdx = userInfo.indexOf(':');
  const authPart = colonIdx >= 0
    ? `${userInfo.slice(0, colonIdx)}:[REDACTED]`
    : '[REDACTED]';
  return `${schemePrefix}${authPart}@${hostPort}`;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

/**
 * Parse IPv4 CIDR including macOS short CIDR notation such as `169.254/16` or `10/8`.
 */
function parseIpv4Cidr(pattern: string): { network: number; mask: number } | null {
  const slash = pattern.indexOf('/');
  if (slash <= 0 || slash !== pattern.lastIndexOf('/')) return null;
  const ipPart = pattern.slice(0, slash);
  const prefixPart = pattern.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixPart)) return null;
  const prefix = Number.parseInt(prefixPart, 10);
  if (prefix < 0 || prefix > 32) return null;

  const octets = ipPart.split('.');
  if (octets.length < 1 || octets.length > 4) return null;
  let network = 0;
  for (let i = 0; i < 4; i++) {
    const raw = octets[i] ?? '0';
    if (!/^\d{1,3}$/.test(raw)) return null;
    const num = Number.parseInt(raw, 10);
    if (num < 0 || num > 255) return null;
    network = ((network << 8) | num) >>> 0;
  }
  const mask = prefix === 0 ? 0 : ((~0 << (32 - prefix)) >>> 0);
  return { network: (network & mask) >>> 0, mask };
}

export function isMandatoryLoopbackHost(unbracketedHost: string): boolean {
  const host = unbracketedHost.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === '0.0.0.0' ||
    host === '::ffff:0.0.0.0' ||
    host === '::ffff:0:0' ||
    host === '::ffff:127.0.0.1' ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(host) ||
    /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(host)
  ) {
    return true;
  }
  const ipv4 = ipv4ToUint32(host);
  if (ipv4 !== null && ((ipv4 >>> 24) === 127 || ipv4 === 0)) {
    return true;
  }
  return false;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchesBypassPattern(
  unbracketedHost: string,
  targetPort: number,
  targetIpv4: number | null,
  rawPattern: string
): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === '*') return true;
  if (pattern === '<local>') {
    return !unbracketedHost.includes('.') && targetIpv4 === null && !unbracketedHost.includes(':');
  }

  if (pattern.includes('/')) {
    if (targetIpv4 === null) return false;
    const cidr = parseIpv4Cidr(pattern);
    if (!cidr) return false;
    return ((targetIpv4 & cidr.mask) >>> 0) === cidr.network;
  }

  let patHost = pattern;
  let patPort: number | null = null;

  if (pattern.startsWith('[')) {
    const bracketMatch = pattern.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!bracketMatch || !bracketMatch[1]) return false;
    patHost = bracketMatch[1];
    if (bracketMatch[2]) {
      patPort = Number.parseInt(bracketMatch[2], 10);
    }
  } else {
    const firstColon = pattern.indexOf(':');
    if (firstColon > 0 && firstColon === pattern.lastIndexOf(':')) {
      const maybePort = pattern.slice(firstColon + 1);
      if (/^\d+$/.test(maybePort)) {
        patHost = pattern.slice(0, firstColon);
        patPort = Number.parseInt(maybePort, 10);
      }
    }
  }

  if (patPort !== null && patPort !== targetPort) {
    return false;
  }
  if (!patHost) return false;

  if (patHost.includes('*')) {
    if (patHost.startsWith('*.') && !patHost.slice(2).includes('*')) {
      const suffix = patHost.slice(1); // e.g. ".local"
      return unbracketedHost.endsWith(suffix) && unbracketedHost.length > suffix.length;
    }
    const collapsed = patHost.replace(/\*+/g, '*');
    const regexSource = '^' + collapsed.split('*').map(escapeRegexLiteral).join('.*') + '$';
    return new RegExp(regexSource).test(unbracketedHost);
  }

  if (patHost.startsWith('.')) {
    const clean = patHost.slice(1);
    if (!clean) return false;
    return unbracketedHost === clean || unbracketedHost.endsWith(`.${clean}`);
  }

  if (unbracketedHost === patHost) {
    return true;
  }
  if (net.isIP(patHost) === 0 && unbracketedHost.endsWith(`.${patHost}`)) {
    return true;
  }
  return false;
}

/**
 * Determine whether `targetUrl` must bypass the proxy.
 * Always bypasses `127.0.0.1` (and `127.0.0.0/8`), `localhost`, and `::1`,
 * plus any matching system `ExceptionsList` or `NO_PROXY` patterns.
 */
export function shouldBypassProxy(
  targetUrl: string | URL,
  exceptions: readonly string[] = [],
  envNoProxy?: string
): boolean {
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return true;
  }

  const rawHost = parsed.hostname.toLowerCase();
  const unbracketedHost =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  if (isMandatoryLoopbackHost(unbracketedHost)) {
    return true;
  }

  const targetPort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  const targetIpv4 = ipv4ToUint32(unbracketedHost);

  const noProxyText =
    envNoProxy !== undefined ? envNoProxy : (process.env.NO_PROXY ?? process.env.no_proxy ?? '');
  const envPatterns = noProxyText ? noProxyText.split(',') : [];

  for (const pattern of exceptions) {
    if (matchesBypassPattern(unbracketedHost, targetPort, targetIpv4, pattern)) {
      return true;
    }
  }
  for (const pattern of envPatterns) {
    if (matchesBypassPattern(unbracketedHost, targetPort, targetIpv4, pattern)) {
      return true;
    }
  }
  return false;
}
