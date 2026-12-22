/**
 * Shared Intranet & Loopback Network Boundary Guard
 * Enforces strict intranet-only host validation across:
 *  - Extension content script activation & test-bridge gating
 *  - Extension backend URL configuration (rejects public internet URLs)
 *  - Backend CORS origin enforcement (extensions + hospital intranet only)
 */

function parseIpv4Octets(hostname) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return null;
  const octets = m.slice(1).map((n) => Number(n));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function cleanHostname(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

/**
 * Strictly local loopback hosts only (used for gating E2E test bridges).
 */
export function isLoopbackHost(hostname) {
  const h = cleanHostname(hostname);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function isPrivateIpv4Octets(octets) {
  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  return false;
}

function parseIpv4MappedIpv6(h) {
  // Dotted-quad form: ::ffff:127.0.0.1
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(h);
  if (dotted) return parseIpv4Octets(dotted[1]);
  // WHATWG URL normalized hex form: ::ffff:7f00:1
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

/**
 * Returns true ONLY for loopback, RFC-1918 private networks, link-local,
 * private IPv6 ULA/link-local, or local hospital intranet DNS names.
 */
export function isIntranetHost(hostname) {
  const h = cleanHostname(hostname);
  if (!h) return false;
  if (isLoopbackHost(h)) return true;

  // Reject malformed dot-only or numeric-looking public strings cleanly
  const octets = parseIpv4Octets(h);
  if (octets) {
    return isPrivateIpv4Octets(octets);
  }

  // IPv6 ULA (fc00::/7), link-local (fe80::/10), or IPv4-mapped private/loopback (::ffff:...)
  if (h.includes(':')) {
    const mapped = parseIpv4MappedIpv6(h);
    if (mapped) return isPrivateIpv4Octets(mapped);
    return /^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h);
  }

  // Reject decimal/hex integer IP encodings (e.g. 134744072 = 8.8.8.8, 0x08080808)
  // and out-of-range dotted quads (e.g. 10.999.0.1)
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h) || /^\d+(?:\.\d+)+$/.test(h)) {
    return false;
  }

  if (
    h.endsWith('.local') ||
    h.endsWith('.intranet') ||
    h.endsWith('.lan') ||
    h.endsWith('.internal')
  ) {
    return true;
  }

  // Single-label internal hospital hostname (e.g. "onehealth", "emr-server"; must contain a letter)
  if (!h.includes('.') && /[a-z]/.test(h) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(h)) {
    return true;
  }

  return false;
}

/**
 * Validates and normalizes an intranet-only backend URL.
 * Throws if the URL is malformed, uses a disallowed protocol, contains credentials,
 * or resolves to a public internet hostname.
 */
export function validateIntranetBackendUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) {
    throw new Error('Backend URL is required');
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid backend URL: "${input}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported backend URL protocol "${parsed.protocol}" (expected http: or https:)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Backend URL must not contain embedded credentials');
  }
  if (!isIntranetHost(parsed.hostname)) {
    throw new Error(
      `Refusing non-intranet backend URL "${parsed.origin}": OOSAI-Lite is strictly intranet-only`
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata',
]);

/**
 * Validates an optional OpenAI-compatible intranet / private-VPC LLM endpoint URL.
 * Rejects public internet URLs unless `allowPrivateVpc === true` AND the hostname matches
 * an explicit allowlist (`allowedHosts` or `allowedOrigins`). Always forbids embedded credentials,
 * cloud metadata IMDS endpoints (e.g. 169.254.169.254), and non-http(s) protocols.
 */
export function validateLlmEndpointUrl(
  rawUrl,
  { allowPrivateVpc = false, allowedHosts = [], allowedOrigins = [] } = {}
) {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid OOSAI_TERM_LLM_URL: "${input}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported OOSAI_TERM_LLM_URL protocol "${parsed.protocol}" (expected http: or https:)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('OOSAI_TERM_LLM_URL must not contain embedded credentials');
  }
  const hostClean = cleanHostname(parsed.hostname);
  const mappedOctets = hostClean.includes(':') ? parseIpv4MappedIpv6(hostClean) : null;
  const mappedDotted = mappedOctets ? mappedOctets.join('.') : '';
  if (BLOCKED_METADATA_HOSTS.has(hostClean) || (mappedDotted && BLOCKED_METADATA_HOSTS.has(mappedDotted))) {
    throw new Error(`Refusing cloud metadata endpoint in OOSAI_TERM_LLM_URL: "${parsed.origin}"`);
  }
  const normalizedUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${parsed.search || ''}`;
  if (isIntranetHost(parsed.hostname)) {
    return normalizedUrl;
  }

  if (allowPrivateVpc) {
    const originHosts = (Array.isArray(allowedOrigins) ? allowedOrigins : [])
      .map((o) => {
        try {
          return new URL(String(o || '')).hostname;
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    const combinedAllowlist = [...(Array.isArray(allowedHosts) ? allowedHosts : []), ...originHosts];
    if (combinedAllowlist.length > 0 && isAllowedEmrHost(parsed.hostname, combinedAllowlist)) {
      return normalizedUrl;
    }
    throw new Error(
      `Refusing OOSAI_TERM_LLM_URL "${parsed.origin}": OOSAI_TERM_LLM_ALLOW_PRIVATE_VPC=1 requires the host to be explicitly allowlisted in OOSAI_TERM_LLM_ALLOWED_HOSTS or OOSAI_ALLOWED_ORIGINS`
    );
  }

  throw new Error(
    `Refusing non-intranet OOSAI_TERM_LLM_URL "${parsed.origin}": public internet LLM endpoints are forbidden unless OOSAI_TERM_LLM_ALLOW_PRIVATE_VPC=1 with explicit allowlist`
  );
}

const EXTENSION_ORIGIN_RE = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/i;

/**
 * Evaluates whether a request Origin header is permitted by the intranet CORS policy.
 * Allows:
 *  - Missing Origin (non-CORS / same-origin / CLI)
 *  - Browser extension origins (chrome-extension://, moz-extension://, safari-web-extension://)
 *  - Canonical HTTP(S) hospital intranet / loopback origins (no credentials/path/query/fragment)
 *  - Explicitly configured exact origins in `configuredOrigins`
 */
export function evaluateCorsOrigin(originHeader, configuredOrigins = []) {
  const origin = String(originHeader || '').trim();
  if (!origin) {
    return { allowed: true, allowOriginHeader: null };
  }

  const explicitList = (Array.isArray(configuredOrigins) ? configuredOrigins : [])
    .map((o) => String(o || '').trim().replace(/\/+$/, ''))
    .filter((o) => o && o !== '*');

  if (explicitList.includes(origin)) {
    return { allowed: true, allowOriginHeader: origin };
  }

  if (EXTENSION_ORIGIN_RE.test(origin)) {
    return { allowed: true, allowOriginHeader: origin };
  }

  try {
    const parsed = new URL(origin);
    // Reject non-canonical origins containing credentials, paths, query strings, or fragments
    if (
      parsed.origin === origin &&
      !parsed.username &&
      !parsed.password &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isIntranetHost(parsed.hostname)
    ) {
      return { allowed: true, allowOriginHeader: origin };
    }
  } catch {
    return { allowed: false, allowOriginHeader: null };
  }

  return { allowed: false, allowOriginHeader: null };
}

/**
 * Checks whether a hostname matches an intranet host OR an explicit build-time EMR host pattern
 * (e.g. exact hostname/IP "10.10.5.20" or suffix wildcard "*.hospital.org").
 */
export function isAllowedEmrHost(hostname, configuredHostPatterns = []) {
  const h = cleanHostname(hostname);
  if (!h) return false;
  if (isIntranetHost(h)) return true;

  const patterns = Array.isArray(configuredHostPatterns) ? configuredHostPatterns : [];
  for (const raw of patterns) {
    const p = normalizeAllowedDomainEntry(raw);
    if (!p) continue;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1); // ".domain"
      if (suffix.length > 1 && h.endsWith(suffix) && h.length > suffix.length) {
        return true;
      }
    } else if (h === p) {
      return true;
    }
  }
  return false;
}

const ALLOWED_SINGLE_LABEL_WILDCARDS = new Set(['local', 'intranet', 'lan', 'internal']);
const VALID_DOMAIN_HOST_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/**
 * Safely normalizes an IT-configured allowed domain / URL / wildcard entry
 * (e.g. "pacs.vendor.com", "*.cloudrad.org", "https://rad.hospital.org/app", "10.10.5.20").
 * Rejects over-broad wildcards ("*", "*.*", "*.com", "<all_urls>") and returns null if invalid.
 */
export function normalizeAllowedDomainEntry(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === '*' || s === '*.*' || s === '<all_urls>' || s.includes('://*/*')) return null;

  // Accept full URL or match pattern by extracting host
  if (/^https?:\/\//i.test(s)) {
    const withoutScheme = s.replace(/^https?:\/\//i, '');
    const hostPort = withoutScheme.split('/')[0];
    s = hostPort.replace(/:\d+$/, '');
  } else {
    s = s.split('/')[0].replace(/:\d+$/, '');
  }

  s = cleanHostname(s);
  if (!s || s === '*' || !VALID_DOMAIN_HOST_RE.test(s)) return null;

  if (s.startsWith('*.')) {
    const suffix = s.slice(2);
    if (!suffix || (!suffix.includes('.') && !ALLOWED_SINGLE_LABEL_WILDCARDS.has(suffix))) {
      return null;
    }
  }
  return s;
}

export function normalizeAllowedDomainsList(rawList) {
  const arr = Array.isArray(rawList)
    ? rawList
    : typeof rawList === 'string'
      ? rawList.split(/[\r\n,]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const norm = normalizeAllowedDomainEntry(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Converts a validated allowed domain entry into Chrome/Firefox/Safari MV3 match patterns
 * suitable for `scripting.registerContentScripts` and `permissions.request`.
 */
export function domainToMatchPatterns(rawEntry) {
  const norm = normalizeAllowedDomainEntry(rawEntry);
  if (!norm) return [];
  return [`https://${norm}/*`, `http://${norm}/*`];
}

/**
 * Validates WebExtension runtime message / port sender identity and origin boundary.
 * - Rejects messages from other extensions (sender.id !== ownExtensionId)
 * - Classifies extension-internal pages (popup/offscreen/extension tabs) vs content-script tabs
 * - Supports Chrome (origin host === runtime.id) AND Firefox/Safari (origin host is profile UUID,
 *   verified via ownExtensionOrigin derived from runtime.getURL(''))
 * - Enforces that content-script senders originate strictly from allowed intranet/EMR http(s) pages
 */
export function validateExtensionSender(
  sender,
  ownExtensionId,
  { requireInternal = false, allowedEmrHosts = [], ownExtensionOrigin = '' } = {}
) {
  if (!sender || typeof sender !== 'object') {
    return { ok: false, reason: 'MISSING_SENDER' };
  }
  if (ownExtensionId && sender.id !== ownExtensionId) {
    return { ok: false, reason: 'FOREIGN_EXTENSION_SENDER' };
  }

  const rawUrl = String(sender.url || sender.tab?.url || '').trim();
  const isInternalUrl = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\//i.test(rawUrl);
  const isInternal = isInternalUrl || (!sender.tab && !rawUrl);

  if (isInternal) {
    if (isInternalUrl) {
      let parsedExt;
      try {
        parsedExt = new URL(rawUrl);
      } catch {
        return { ok: false, reason: 'MALFORMED_SENDER_URL' };
      }

      const parsedExtOrigin = `${parsedExt.protocol}//${parsedExt.host}`.toLowerCase();
      const expectedOrigin = String(ownExtensionOrigin || '').trim().replace(/\/+$/, '').toLowerCase();
      if (expectedOrigin) {
        if (parsedExtOrigin !== expectedOrigin) {
          return { ok: false, reason: 'EXTENSION_ORIGIN_MISMATCH' };
        }
      } else if (
        parsedExt.protocol.toLowerCase() === 'chrome-extension:' &&
        ownExtensionId &&
        parsedExt.hostname.toLowerCase() !== String(ownExtensionId).toLowerCase()
      ) {
        return { ok: false, reason: 'EXTENSION_ORIGIN_MISMATCH' };
      }
    }
    return { ok: true, kind: 'internal' };
  }

  if (requireInternal) {
    return { ok: false, reason: 'INTERNAL_EXTENSION_PAGE_REQUIRED' };
  }

  if (!rawUrl) {
    return { ok: false, reason: 'MISSING_TAB_URL' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'MALFORMED_TAB_URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'DISALLOWED_TAB_PROTOCOL' };
  }
  if (!isAllowedEmrHost(parsed.hostname, allowedEmrHosts)) {
    return { ok: false, reason: 'NON_INTRANET_EMR_TAB' };
  }

  return { ok: true, kind: 'content', hostname: parsed.hostname };
}
