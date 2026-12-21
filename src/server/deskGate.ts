import type { IncomingMessage } from 'node:http';

// Headers a reverse proxy or tunnel adds when it forwards a request (Tailscale Serve/Funnel, Cloudflare Tunnel and
// Access, generic proxies). The desk listener only serves the browser on this machine, so a request carrying any of
// them came through a proxy and is refused. The remote listener reuses this list to know what it may trust.
export const forwardingHeaderNames = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'tailscale-user-login',
  'cf-connecting-ip',
  'cf-ray',
  'cf-access-authenticated-user-email',
  'cf-access-jwt-assertion',
] as const;

// Sec-Fetch-Site values a request from AiHub's own page or a typed address carries. A missing header (node scripts,
// curl, run-story sessions) passes too; only browsers send it, and a browser sends it on every request.
const allowedSecFetchSites = ['same-origin', 'none'];

export type DeskRefusal =
  | { reason: 'forwarding_header'; headerName: string }
  | { reason: 'sec_fetch_site'; secFetchSite: string };

// Returns why the desk listener refuses the request, or undefined when it may pass. Names only the header, never its
// value: Cf-Access-Jwt-Assertion and similar carry tokens.
export function findDeskRefusal(request: IncomingMessage): DeskRefusal | undefined {
  const headerName = forwardingHeaderNames.find(name => request.headers[name] !== undefined);
  if (headerName !== undefined) {
    return { reason: 'forwarding_header', headerName };
  }

  const secFetchSite = request.headers['sec-fetch-site'];
  if (secFetchSite !== undefined && !allowedSecFetchSites.includes(String(secFetchSite))) {
    return { reason: 'sec_fetch_site', secFetchSite: String(secFetchSite) };
  }

  return undefined;
}
