import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Which addresses the server itself may call because a user named them (a guest node, a community node).
 *
 * A node's address is given by its owner, and the server then calls it: without a rule, any account could make the
 * server call services only the server can reach (its own loopback, a cloud metadata address, a database on the LAN).
 *
 *   GH_NODE_NET=open     (default) anything but link-local and metadata addresses and the API's own port. Right for a
 *                        lab, a tailnet or one machine, where nodes do live on private addresses.
 *   GH_NODE_NET=public   public addresses only: no loopback, private (RFC 1918), carrier-grade NAT, link-local or
 *                        unique-local IPv6. Right when anyone on the internet can create an account.
 *   GH_NODE_ALLOW        comma-separated hosts or CIDR prefixes allowed in any mode, e.g. "100.64.0.0/10,node.example.org".
 *
 * The name is resolved once here; a name whose answer changes afterwards is not followed (the call uses the URL as
 * given, so a deployment that must rule that out puts its nodes behind fixed addresses and GH_NODE_ALLOW).
 */
export type NetMode = 'open' | 'public';
export const netMode = (): NetMode => (process.env.GH_NODE_NET === 'public' ? 'public' : 'open');

const v4 = (ip: string) => ip.split('.').map(Number);
const inV4 = (ip: string, base: string, bits: number) => {
  const a = v4(ip), b = v4(base);
  const n = (x: number[]) => ((x[0] << 24) | (x[1] << 16) | (x[2] << 8) | x[3]) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (n(a) & mask) === (n(b) & mask);
};
type Kind = 'loopback' | 'private' | 'cgnat' | 'link_local' | 'unspecified' | 'multicast' | 'public';
/** What kind of address this is. IPv4-mapped IPv6 is read as its IPv4 address. */
export function kindOf(ip: string): Kind {
  const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];
  if (isIP(ip) === 4) {
    if (inV4(ip, '127.0.0.0', 8)) return 'loopback';
    if (inV4(ip, '0.0.0.0', 8)) return 'unspecified';
    if (inV4(ip, '169.254.0.0', 16)) return 'link_local';
    if (inV4(ip, '10.0.0.0', 8) || inV4(ip, '172.16.0.0', 12) || inV4(ip, '192.168.0.0', 16)) return 'private';
    if (inV4(ip, '100.64.0.0', 10)) return 'cgnat';
    if (inV4(ip, '224.0.0.0', 4) || inV4(ip, '240.0.0.0', 4)) return 'multicast';
    return 'public';
  }
  const x = ip.toLowerCase();
  if (x === '::1') return 'loopback';
  if (x === '::') return 'unspecified';
  if (/^fe[89ab]/.test(x)) return 'link_local';
  if (/^f[cd]/.test(x)) return 'private';
  if (/^ff/.test(x)) return 'multicast';
  return 'public';
}

function allowed(host: string, ips: string[]): boolean {
  for (const raw of (process.env.GH_NODE_ALLOW ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (raw === host.toLowerCase()) return true;
    const m = raw.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
    if (m && ips.some((ip) => isIP(ip) === 4 && inV4(ip, m[1], Number(m[2])))) return true;
    if (ips.includes(raw)) return true;
  }
  return false;
}

const WHY: Record<Exclude<Kind, 'public'>, string> = {
  loopback: 'it is this server\'s own loopback address',
  private: 'it is a private network address',
  cgnat: 'it is a carrier-grade NAT address (100.64.0.0/10)',
  link_local: 'it is a link-local address (where cloud metadata services live)',
  unspecified: 'it is not an address of a host',
  multicast: 'it is not an address of one host',
};

/**
 * Why the server may not call `url`, or null when it may. `resolve` stands in for DNS in tests.
 */
export async function endpointProblem(url: string, resolve: (host: string) => Promise<string[]> = async (h) => (await lookup(h, { all: true })).map((a) => a.address)): Promise<string | null> {
  let u: URL;
  try { u = new URL(url); } catch { return 'not a URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'the address must start with http:// or https://';
  if (u.username || u.password) return 'the address must not carry a user name or password';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let ips: string[];
  try { ips = isIP(host) ? [host] : await resolve(host); } catch { return `the name ${host} does not resolve from this server`; }
  if (!ips.length) return `the name ${host} does not resolve from this server`;
  if (allowed(host, ips)) return null;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  for (const ip of ips) {
    const k = kindOf(ip);
    if (k === 'link_local' || k === 'unspecified' || k === 'multicast') return `${host} is refused: ${WHY[k]}`;
    // Never the API itself: a node cannot be this server.
    if (k === 'loopback' && port === Number(process.env.API_PORT ?? 8787)) return `${host}:${port} is this server's own API, not a GeoNode`;
    if (netMode() === 'public' && k !== 'public') return `${host} is refused: ${WHY[k]}, and this deployment accepts nodes on public addresses only (GH_NODE_NET=public; an administrator can allow a host with GH_NODE_ALLOW)`;
  }
  return null;
}
