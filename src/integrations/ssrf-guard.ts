import { BadRequestException } from '@nestjs/common';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

const defaultDnsLookup: DnsLookupFn = (hostname) =>
  dnsLookup(hostname, { all: true });

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToUint32(ip);
  if (num === null) return true;

  const first = (num >>> 24) & 0xff;
  const second = (num >>> 16) & 0xff;

  if (first === 0) return true; // 0.0.0.0/8 (this network)
  if (first === 10) return true; // 10.0.0.0/8 (RFC 1918 private)
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (first === 127) return true; // 127.0.0.0/8 (loopback)
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 (RFC 1918 private)
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 (RFC 1918 private)
  if (first >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved

  return false;
}

function extractMappedIpv4FromIpv6(normalized: string): string | null {
  if (!normalized.startsWith('::ffff:')) return null;
  const tail = normalized.slice('::ffff:'.length);

  if (isIP(tail) === 4) {
    return tail;
  }

  // Hex form such as ::ffff:7f00:0001 or ::ffff:a9fe:a9fe
  const hexParts = tail.split(':');
  if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
    const high = Number.parseInt(hexParts[0], 16);
    const low = Number.parseInt(hexParts[1], 16);
    return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
  }

  return null;
}

function isBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split('%')[0];

  if (normalized === '::' || normalized === '::1') return true;

  const mappedIpv4 = extractMappedIpv4FromIpv6(normalized);
  if (mappedIpv4 !== null) {
    return isBlockedIpv4(mappedIpv4);
  }

  // fc00::/7 (Unique Local Addresses: fc00..fdff)
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;

  // fe80::/10 (Link-Local Addresses: fe80..febf)
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;

  // ff00::/8 (Multicast)
  if (/^ff[0-9a-f]{2}:/.test(normalized)) return true;

  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const version = isIP(cleaned);
  if (version === 4) return isBlockedIpv4(cleaned);
  if (version === 6) return isBlockedIpv6(cleaned);
  return true;
}

export async function assertSafeWebhookUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BadRequestException('URL de webhook inválida.');
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestException('Apenas URLs HTTPS são permitidas para webhooks.');
  }

  if (parsed.username || parsed.password) {
    throw new BadRequestException('Credenciais embutidas na URL de webhook não são permitidas.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new BadRequestException('Hostname da URL de webhook inválido.');
  }

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new BadRequestException('Hostname interno ou localhost não é permitido para webhooks.');
  }

  // Se o hostname já for um IP literal, valida diretamente sem DNS
  if (isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new BadRequestException(
        'Endereço IP privado, loopback ou reservado não é permitido para webhooks.',
      );
    }
    return parsed;
  }

  let resolved: DnsLookupAddress[];
  try {
    resolved = await lookupFn(hostname);
  } catch {
    throw new BadRequestException('Não foi possível resolver o DNS do host informado.');
  }

  if (!resolved || resolved.length === 0) {
    throw new BadRequestException('O host informado não retornou endereços DNS válidos.');
  }

  for (const record of resolved) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new BadRequestException(
        'O host informado resolve para um endereço IP privado, loopback ou reservado.',
      );
    }
  }

  return parsed;
}
