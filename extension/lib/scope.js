// The same scope definition feeds the rule compiler, review UI and origin prompt.
export const WEB_ORIGINS = Object.freeze(['http://*/*', 'https://*/*']);
export const SCOPE_MODES = Object.freeze(['', 'filtered', 'hosts', 'http', 'https', 'all']);
const CREDENTIAL_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'cookie2', 'x-api-key', 'api-key', 'x-auth-token',
]);
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const exactHost = (host) => /^\d+\.\d+\.\d+\.\d+$/.test(host);
const domainOrigins = (host, schemes = ['http', 'https']) => schemes
  .map((scheme) => `${scheme}://${exactHost(host) ? '' : '*.'}${host}/*`);
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseHosts(text = '') {
  const hosts = [...new Set(text.toLowerCase().split(/[\s,]+/).filter(Boolean))];
  if (hosts.length > 20) return null;
  for (const host of hosts) {
    if (!HOST.test(host) || host.length > 253 || (!host.includes('.') && host !== 'localhost')) return null;
    try {
      if (new URL(`https://${host}/`).hostname !== host) return null;
    } catch {
      return null;
    }
  }
  return hosts;
}

export function exactWebOrigin(scheme, text = '') {
  const input = text.trim().toLowerCase();
  if (!['http', 'https'].includes(scheme) || !input.startsWith(`${scheme}://`)
    || !/^https?:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/.test(input)) return null;
  try {
    const url = new URL(input);
    const canonical = input.replace(/\/$/, '');
    const defaultPort = scheme === 'https' ? '443' : '80';
    const canonicalHost = HOST.test(url.hostname);
    return canonicalHost
      && (canonical === url.origin || !url.port && canonical === `${url.origin}:${defaultPort}`) ? url : null;
  } catch {
    return null;
  }
}

function isDevelopmentHost(host) {
  if (host === 'localhost') return true;
  if (!exactHost(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 127 || first === 10 || first === 172 && second >= 16 && second <= 31
    || first === 192 && second === 168;
}

export function getScope(profile, hasRequesters = profile.resourceTypes == null
  || profile.resourceTypes.some((type) => type !== 'main_frame' && type !== 'websocket')) {
  const { scopeMode, destinationHosts, initiatorHosts, destinationOrigin } = profile;
  const setsValue = (row) => row.enabled && row.operation !== 'remove';
  const hasValues = [...(profile.requestHeaders ?? []), ...(profile.responseHeaders ?? [])].some(setsValue);
  const hasCredentials = hasValues && (profile.credentialValues === true || profile.requestHeaders?.some((row) => setsValue(row)
    && CREDENTIAL_HEADERS.has(String(row.name ?? '').trim().toLowerCase())));
  const hasFilters = profile.filters?.some((filter) => filter.enabled);
  if (hasCredentials && !['https', 'http'].includes(scopeMode)) return { issue: 'credential_scope' };
  if (!scopeMode) return { issue: 'scope_required' };
  if (scopeMode === 'filtered' ? !hasFilters : hasFilters) {
    return { issue: scopeMode === 'filtered' ? 'filters_required' : 'filters_incompatible' };
  }
  if (scopeMode === 'all') {
    return {
      destinationOrigins: hasValues ? [WEB_ORIGINS[1]] : [...WEB_ORIGINS],
      condition: { regexFilter: hasValues ? '^https://' : '^https?://' },
      httpsOnly: hasValues,
    };
  }

  const extra = hasRequesters ? parseHosts(initiatorHosts) : [];
  if (!extra) return { issue: 'initiator_hosts_invalid' };
  const requestingOrigins = extra.flatMap((host) => domainOrigins(host));
  if (scopeMode === 'http' || scopeMode === 'https') {
    const url = exactWebOrigin(scopeMode, destinationOrigin);
    if (!url) return { issue: 'destination_origin_invalid' };
    const plaintext = scopeMode === 'http' && hasValues;
    if (plaintext && !isDevelopmentHost(url.hostname)) return { issue: 'public_http_values' };
    return {
      destinationOrigins: [`${url.protocol}//${url.hostname}:${url.port || (scopeMode === 'https' ? 443 : 80)}/*`],
      requestingOrigins,
      plaintext,
      credentialBreadth: hasCredentials && extra.length > 0,
      condition: {
        regexFilter: `^${escapeRegex(url.origin)}/`,
        initiatorDomains: [...new Set([url.hostname, ...extra])],
      },
    };
  }

  const destinations = parseHosts(destinationHosts);
  if (!destinations?.length) return { issue: 'destination_hosts_invalid' };
  const initiators = [...new Set([...destinations, ...extra])];
  return {
    destinationOrigins: destinations.flatMap((host) => domainOrigins(host, hasValues ? ['https'] : undefined)),
    requestingOrigins,
    httpsOnly: hasValues,
    guardHttp: hasValues && scopeMode === 'filtered',
    condition: {
      requestDomains: destinations,
      initiatorDomains: initiators,
      ...(scopeMode === 'hosts' ? { regexFilter: hasValues ? '^https://' : '^https?://' } : {}),
    },
  };
}
