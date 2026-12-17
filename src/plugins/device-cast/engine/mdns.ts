import dgram from 'node:dgram';
import os from 'node:os';

import type { CastLogger } from './logger';

export interface MdnsServiceRecord {
  serviceType: string;
  instanceName: string;
  host: string;
  port: number;
  txt: Record<string, string>;
}

const MDNS_MULTICAST_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

const DNS_TYPE_A = 1;
const DNS_TYPE_PTR = 12;
const DNS_TYPE_TXT = 16;
const DNS_TYPE_SRV = 33;

const encodeDnsName = (name: string): Buffer => {
  const labels = name
    .replace(/\.$/, '')
    .split('.')
    .filter((label) => label.length > 0);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const encoded = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([encoded.length]), encoded);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
};

const buildPtrQuery = (
  serviceTypes: string[],
  unicastResponse: boolean,
): Buffer => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0, 2);
  header.writeUInt16BE(serviceTypes.length, 4);

  const questions: Buffer[] = [];
  const qclass = unicastResponse ? 0x8001 : 0x0001;
  for (const serviceType of serviceTypes) {
    const qname = encodeDnsName(serviceType);
    const meta = Buffer.alloc(4);
    meta.writeUInt16BE(DNS_TYPE_PTR, 0);
    meta.writeUInt16BE(qclass, 2);
    questions.push(qname, meta);
  }

  return Buffer.concat([header, ...questions]);
};

const readDnsName = (
  buf: Buffer,
  startOffset: number,
): { name: string; nextOffset: number } | null => {
  const labels: string[] = [];
  let offset = startOffset;
  let nextOffset = -1;
  let jumps = 0;

  while (offset < buf.length && jumps < 32) {
    const len = buf[offset];
    if (len === 0) {
      if (nextOffset === -1) nextOffset = offset + 1;
      break;
    }

    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      const pointer = ((len & 0x3f) << 8) | buf[offset + 1];
      if (nextOffset === -1) nextOffset = offset + 2;
      offset = pointer;
      jumps++;
      continue;
    }

    const labelStart = offset + 1;
    const labelEnd = labelStart + len;
    if (labelEnd > buf.length) return null;
    labels.push(buf.subarray(labelStart, labelEnd).toString('utf8'));
    offset = labelEnd;
  }

  if (nextOffset === -1) return null;
  return { name: labels.join('.'), nextOffset };
};

interface ParsedRecords {
  ptrs: { serviceType: string; instanceName: string }[];
  srvs: Map<string, { target: string; port: number }>;
  txts: Map<string, Record<string, string>>;
  ips: Map<string, string>;
}

const parseDnsPacket = (buf: Buffer, acc: ParsedRecords): boolean => {
  if (buf.length < 12) return false;
  const flags = buf.readUInt16BE(2);
  // Ignore pure queries (QR bit = 0)
  if ((flags & 0x8000) === 0) return false;

  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  const totalRecords = anCount + nsCount + arCount;

  let offset = 12;
  for (let i = 0; i < qdCount; i++) {
    const parsed = readDnsName(buf, offset);
    if (!parsed || parsed.nextOffset + 4 > buf.length) return false;
    offset = parsed.nextOffset + 4;
  }

  for (let i = 0; i < totalRecords; i++) {
    const parsed = readDnsName(buf, offset);
    if (!parsed || parsed.nextOffset + 10 > buf.length) return false;

    const recordName = parsed.name.toLowerCase();
    const type = buf.readUInt16BE(parsed.nextOffset);
    const rdLength = buf.readUInt16BE(parsed.nextOffset + 8);
    const rdataStart = parsed.nextOffset + 10;
    const rdataEnd = rdataStart + rdLength;
    if (rdataEnd > buf.length) return false;

    if (type === DNS_TYPE_PTR) {
      const target = readDnsName(buf, rdataStart);
      if (target) {
        acc.ptrs.push({
          serviceType: recordName,
          instanceName: target.name,
        });
      }
    } else if (type === DNS_TYPE_SRV && rdLength >= 6) {
      const port = buf.readUInt16BE(rdataStart + 4);
      const target = readDnsName(buf, rdataStart + 6);
      if (target) {
        acc.srvs.set(recordName, {
          target: target.name.toLowerCase(),
          port,
        });
      }
    } else if (type === DNS_TYPE_TXT) {
      const txtMap: Record<string, string> = {
        ...(acc.txts.get(recordName) ?? {}),
      };
      let cursor = rdataStart;
      while (cursor < rdataEnd) {
        const entryLen = buf[cursor];
        cursor++;
        if (entryLen === 0 || cursor + entryLen > rdataEnd) break;
        const entry = buf.subarray(cursor, cursor + entryLen).toString('utf8');
        cursor += entryLen;
        const eqIndex = entry.indexOf('=');
        if (eqIndex > 0) {
          txtMap[entry.slice(0, eqIndex)] = entry.slice(eqIndex + 1);
        }
      }
      acc.txts.set(recordName, txtMap);
    } else if (type === DNS_TYPE_A && rdLength === 4) {
      const ip = `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`;
      acc.ips.set(recordName, ip);
    }

    offset = rdataEnd;
  }

  return true;
};

const getActiveIpv4Addresses = (): string[] => {
  const addresses: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    if (!entries) continue;
    for (const entry of entries) {
      if (
        entry.family === 'IPv4' &&
        !entry.internal &&
        !entry.address.startsWith('169.254.')
      ) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
};

/**
 * Performs a bounded, on-demand mDNS scan across EVERY active IPv4 interface
 * (avoiding Windows routing multicast exclusively to VMware/WSL virtual adapters)
 * and closes all UDP sockets immediately after the scan window.
 */
export const discoverMdnsServices = (
  serviceTypes: string[],
  timeoutMs = 2500,
  logger?: CastLogger,
): Promise<MdnsServiceRecord[]> =>
  new Promise((resolve) => {
    const normalizedTypes = new Set(
      serviceTypes.map((type) => type.toLowerCase().replace(/\.$/, '')),
    );
    const localIps = getActiveIpv4Addresses();
    const localIpSet = new Set(localIps);

    const acc: ParsedRecords = {
      ptrs: [],
      srvs: new Map(),
      txts: new Map(),
      ips: new Map(),
    };
    const senderIps = new Map<string, string>();
    const sockets: dgram.Socket[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    let closed = false;

    const handleMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      if (localIpSet.has(rinfo.address)) return;
      const beforeCount = acc.ptrs.length;
      const wasResponse = parseDnsPacket(msg, acc);
      if (!wasResponse) return;
      for (let i = beforeCount; i < acc.ptrs.length; i++) {
        senderIps.set(acc.ptrs[i].instanceName.toLowerCase(), rinfo.address);
      }
      logger?.debug('mdns', `Received mDNS response from ${rinfo.address}`, {
        newPtrs: acc.ptrs.length - beforeCount,
      });
    };

    const finalize = () => {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      for (const sock of sockets) {
        try {
          sock.close();
        } catch {
          // Already closed
        }
      }

      const seen = new Map<string, MdnsServiceRecord>();
      for (const ptr of acc.ptrs) {
        if (!normalizedTypes.has(ptr.serviceType)) continue;
        const instanceKey = ptr.instanceName.toLowerCase();
        const srv = acc.srvs.get(instanceKey);
        const host =
          (srv ? acc.ips.get(srv.target) : undefined) ??
          senderIps.get(instanceKey);
        if (!host) continue;

        const defaultPort = ptr.serviceType.includes('googlecast')
          ? 8009
          : 7000;
        const port = srv?.port ?? defaultPort;
        const dedupKey = `${ptr.serviceType}:${host}:${port}`;
        if (!seen.has(dedupKey)) {
          seen.set(dedupKey, {
            serviceType: ptr.serviceType,
            instanceName: ptr.instanceName,
            host,
            port,
            txt: acc.txts.get(instanceKey) ?? {},
          });
        }
      }

      const records = Array.from(seen.values());
      logger?.debug('mdns', 'mDNS scan completed', {
        interfaces: localIps,
        foundCount: records.length,
      });
      resolve(records);
    };

    const unicastQuery = buildPtrQuery(Array.from(normalizedTypes), true);
    const multicastQuery = buildPtrQuery(Array.from(normalizedTypes), false);

    // 1. Shared multicast listener on UDP 5353 (catches devices replying to 224.0.0.251:5353)
    const listenerSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sockets.push(listenerSock);
    listenerSock.on('error', (err) => {
      logger?.debug('mdns', `Multicast listener 5353 warning: ${err.message}`);
    });
    listenerSock.on('message', handleMessage);
    listenerSock.bind(MDNS_PORT, () => {
      for (const ip of localIps) {
        try {
          listenerSock.addMembership(MDNS_MULTICAST_ADDR, ip);
        } catch {
          // Ignore interfaces that disallow multicast membership
        }
        try {
          listenerSock.setMulticastInterface(ip);
          listenerSock.send(
            multicastQuery,
            0,
            multicastQuery.length,
            MDNS_PORT,
            MDNS_MULTICAST_ADDR,
          );
        } catch {
          // Ignore send errors on virtual interfaces
        }
      }
    });

    // 2. Per-interface unicast-response sockets (catches QU replies directly to each LAN adapter)
    for (const ip of localIps) {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(sock);
      sock.on('error', (err) => {
        logger?.debug('mdns', `Socket error on ${ip}: ${err.message}`);
      });
      sock.on('message', handleMessage);
      sock.bind(0, ip, () => {
        try {
          sock.setMulticastTTL(255);
          sock.setMulticastInterface(ip);
        } catch {
          // Ignore restricted interface options
        }
        const sendQuery = () => {
          if (closed) return;
          sock.send(
            unicastQuery,
            0,
            unicastQuery.length,
            MDNS_PORT,
            MDNS_MULTICAST_ADDR,
          );
        };
        sendQuery();
        timers.push(setTimeout(sendQuery, 800));
      });
    }

    timers.push(setTimeout(finalize, timeoutMs));
  });
