import { BlockList, isIP } from "node:net";

// The networks whose devices may use `lurkloot serve` without the access token
// (#1276). Only the address of the socket's peer is ever matched: what a
// forwarding header claims is the client's to write.

export interface TrustedNetworks {
  // As configured, for the log.
  ranges: readonly string[];
  includes(address: string | undefined): boolean;
}

export const NO_TRUSTED_NETWORKS: TrustedNetworks = { ranges: [], includes: () => false };

// A socket on a dual-stack bind reports IPv4 peers as ::ffff:a.b.c.d, and a
// link-local peer may carry its interface (fe80::1%eth0).
export function normalizeAddress(address: string): string {
  const plain = address.replace(/%.*$/, "");
  return /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(plain)?.[1] ?? plain;
}

// Whether an IPv6 address is an IPv4-mapped one, however it is written.
function isMapped(address: string): boolean {
  return new URL(`http://[${address}]/`).hostname.startsWith("[::ffff:");
}

// Reads a comma- or space-separated list of addresses and CIDR ranges. Throws
// on an entry it cannot read, rather than trusting less or more than was meant.
export function parseTrustedNetworks(value: string): TrustedNetworks {
  const ranges = value.split(/[\s,]+/).filter(Boolean);
  if (ranges.length === 0) return NO_TRUSTED_NETWORKS;
  // One list per family: an IPv6 range must not match IPv4 peers through
  // their mapped form.
  const lists = { 4: new BlockList(), 6: new BlockList() };
  for (const range of ranges) {
    const [address = "", prefixText, ...rest] = range.split("/");
    const family = address.includes("%") ? 0 : isIP(address);
    const bits = family === 4 ? 32 : 128;
    const prefix = prefixText === undefined ? bits : Number(prefixText);
    const prefixIsNumber = prefixText === undefined || /^\d{1,3}$/.test(prefixText);
    if ((family !== 4 && family !== 6) || rest.length > 0 || !prefixIsNumber || prefix > bits)
      throw new Error(
        `${JSON.stringify(range)} is not an IP address or a range such as 192.168.1.0/24`,
      );
    // Peers are matched by their plain IPv4 address, so this would match none.
    if (family === 6 && isMapped(address))
      throw new Error(`write ${range} as a plain IPv4 address or range`);
    if (prefix === 0) throw new Error(`${range} would trust every address`);
    lists[family].addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return {
    ranges,
    includes: (address) => {
      if (!address) return false;
      const plain = normalizeAddress(address);
      const family = isIP(plain);
      if (family !== 4 && family !== 6) return false;
      return lists[family].check(plain, family === 4 ? "ipv4" : "ipv6");
    },
  };
}
