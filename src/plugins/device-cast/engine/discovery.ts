import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';

import { discoverMdnsServices } from './mdns';
import { extractXmlTag, fetchWithTimeout, resolveRelativeUrl } from './network';

import type { CastLogger } from './logger';
import type { CastDevice, DeviceCapabilities } from './types';

const SSDP_MULTICAST_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

const SSDP_SEARCH_TARGETS = [
  'upnp:rootdevice',
  'ssdp:all',
  'urn:schemas-upnp-org:device:MediaRenderer:1',
  'urn:schemas-upnp-org:service:AVTransport:1',
];

const buildSsdpSearchPacket = (st: string): Buffer =>
  Buffer.from(
    [
      'M-SEARCH * HTTP/1.1',
      `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
      'MAN: "ssdp:discover"',
      'MX: 2',
      `ST: ${st}`,
      'USER-AGENT: PearDesktop/1.0 UPnP/1.1 DeviceCast/1.0',
      '',
      '',
    ].join('\r\n'),
    'utf8',
  );

const parseHttpHeaders = (raw: string): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = val;
  }
  return headers;
};

interface ActiveInterface {
  name: string;
  address: string;
}

const getActiveIpv4Interfaces = (): ActiveInterface[] => {
  const list: ActiveInterface[] = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (!entries) continue;
    for (const entry of entries) {
      if (
        entry.family === 'IPv4' &&
        !entry.internal &&
        !entry.address.startsWith('169.254.')
      ) {
        list.push({ name, address: entry.address });
      }
    }
  }
  return list;
};

interface RawSsdpLocation {
  location: string;
  host: string;
  st?: string;
  server?: string;
  viaInterface: string;
}

/**
 * Sends SSDP M-SEARCH on EVERY active IPv4 interface so Windows machines with
 * VMware/WSL/Hyper-V/VPN adapters still discover LAN radios and Smart TVs.
 */
const discoverSsdpLocations = (
  timeoutMs = 2500,
  logger?: CastLogger,
): Promise<RawSsdpLocation[]> =>
  new Promise((resolve) => {
    const interfaces = getActiveIpv4Interfaces();
    logger?.info(
      'discovery',
      `Scanning SSDP on ${interfaces.length} IPv4 interface(s)`,
      interfaces,
    );

    if (interfaces.length === 0) {
      resolve([]);
      return;
    }

    const locations = new Map<string, RawSsdpLocation>();
    const sockets: dgram.Socket[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    let closed = false;

    const finalize = () => {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      for (const sock of sockets) {
        try {
          sock.close();
        } catch {
          // Socket already closed
        }
      }
      const list = Array.from(locations.values());
      logger?.info(
        'discovery',
        `SSDP collected ${list.length} unique endpoint(s)`,
        list,
      );
      resolve(list);
    };

    for (const iface of interfaces) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(socket);

      socket.on('error', (err) => {
        logger?.debug(
          'ssdp',
          `Socket error on ${iface.name} (${iface.address}): ${err.message}`,
        );
      });

      socket.on('message', (msg, rinfo) => {
        const text = msg.toString('utf8');
        const headers = parseHttpHeaders(text);
        const location = headers.location;
        if (!location) return;
        if (!locations.has(location)) {
          const record: RawSsdpLocation = {
            location,
            host: rinfo.address,
            st: headers.st,
            server: headers.server,
            viaInterface: `${iface.name} (${iface.address})`,
          };
          locations.set(location, record);
          logger?.debug(
            'ssdp',
            `Reply from ${rinfo.address} via ${iface.name}: ${location}`,
            { st: headers.st, server: headers.server },
          );
        }
      });

      socket.bind(0, iface.address, () => {
        try {
          socket.setMulticastTTL(2);
          socket.setMulticastInterface(iface.address);
        } catch {
          // Ignore on restricted interfaces
        }

        const sendAll = () => {
          if (closed) return;
          for (const st of SSDP_SEARCH_TARGETS) {
            const packet = buildSsdpSearchPacket(st);
            socket.send(
              packet,
              0,
              packet.length,
              SSDP_PORT,
              SSDP_MULTICAST_ADDR,
            );
          }
        };

        sendAll();
        timers.push(setTimeout(sendAll, 700));
      });
    }

    timers.push(setTimeout(finalize, timeoutMs));
  });

const parseServiceControlUrl = (
  xml: string,
  baseUrl: string,
  serviceFragment: string,
): string | undefined => {
  const serviceBlocks = xml.match(/<service>[\s\S]*?<\/service>/gi) ?? [];
  for (const block of serviceBlocks) {
    const serviceType = extractXmlTag(block, 'serviceType') ?? '';
    if (!serviceType.toLowerCase().includes(serviceFragment.toLowerCase())) {
      continue;
    }
    const controlUrl = extractXmlTag(block, 'controlURL');
    if (controlUrl) {
      return resolveRelativeUrl(baseUrl, controlUrl);
    }
  }
  return undefined;
};

const cleanOptionalText = (value: string | null): string | undefined => {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const probeFsapiEndpoint = async (
  host: string,
  pin: string,
  logger?: CastLogger,
  timeoutMs = 1000,
): Promise<{
  baseUrl: string;
  friendlyName?: string;
  standby?: boolean;
} | null> => {
  const checkDeviceXml = async () => {
    try {
      const deviceRes = await fetchWithTimeout(
        `http://${host}/device`,
        {},
        timeoutMs,
      );
      if (!deviceRes.ok) return null;
      const xml = await deviceRes.text();
      const webfsapi = cleanOptionalText(extractXmlTag(xml, 'webfsapi'));
      if (!webfsapi) return null;
      const friendlyName = cleanOptionalText(
        extractXmlTag(xml, 'friendlyName'),
      );
      logger?.debug('fsapi', `Detected Frontier Silicon FSAPI at ${webfsapi}`, {
        friendlyName,
      });
      const powerRes = await fetchWithTimeout(
        `${webfsapi}/GET/netRemote.sys.power?pin=${encodeURIComponent(pin)}`,
        {},
        timeoutMs,
      ).catch(() => null);
      let standby: boolean | undefined;
      if (powerRes?.ok) {
        const powerXml = await powerRes.text();
        const u8 = extractXmlTag(powerXml, 'u8');
        if (u8 === '0') standby = true;
        else if (u8 === '1') standby = false;
      }
      return { baseUrl: webfsapi, friendlyName, standby };
    } catch {
      return null;
    }
  };

  const checkDirectFsapi = async () => {
    try {
      const baseUrl = `http://${host}/fsapi`;
      const res = await fetchWithTimeout(
        `${baseUrl}/GET/netRemote.sys.info.friendlyName?pin=${encodeURIComponent(pin)}`,
        {},
        timeoutMs,
      );
      if (!res.ok) return null;
      const xml = await res.text();
      const friendlyName = cleanOptionalText(extractXmlTag(xml, 'c8_array'));
      logger?.debug('fsapi', `Detected direct FSAPI at ${baseUrl}`, {
        friendlyName,
      });
      return { baseUrl, friendlyName };
    } catch {
      return null;
    }
  };

  const [fromDevice, fromDirect] = await Promise.all([
    checkDeviceXml(),
    checkDirectFsapi(),
  ]);
  return fromDevice ?? fromDirect;
};

const inspectDlnaLocation = async (
  location: string,
  fallbackHost: string,
  fsapiPin: string,
  fsapiCache: Map<
    string,
    Promise<{
      baseUrl: string;
      friendlyName?: string;
      standby?: boolean;
    } | null>
  >,
  logger?: CastLogger,
  timeoutMs = 1500,
): Promise<CastDevice | null> => {
  try {
    const res = await fetchWithTimeout(location, {}, timeoutMs);
    if (!res.ok) {
      logger?.debug('ssdp', `Skipping ${location}: HTTP ${res.status}`);
      return null;
    }
    const xml = await res.text();

    const parsedLocation = new URL(location);
    const host = parsedLocation.hostname || fallbackHost;
    const port = parsedLocation.port !== '' ? Number(parsedLocation.port) : 80;

    const avTransportUrl = parseServiceControlUrl(xml, location, 'AVTransport');
    const renderingControlUrl = parseServiceControlUrl(
      xml,
      location,
      'RenderingControl',
    );
    const connectionManagerUrl = parseServiceControlUrl(
      xml,
      location,
      'ConnectionManager',
    );

    const directWebFsapi = cleanOptionalText(extractXmlTag(xml, 'webfsapi'));
    let fsapiInfo: {
      baseUrl: string;
      friendlyName?: string;
      standby?: boolean;
    } | null = null;

    if (directWebFsapi) {
      fsapiInfo = {
        baseUrl: directWebFsapi,
        friendlyName: cleanOptionalText(extractXmlTag(xml, 'friendlyName')),
      };
    } else {
      let cachedPromise = fsapiCache.get(host);
      if (!cachedPromise) {
        cachedPromise = probeFsapiEndpoint(host, fsapiPin, logger);
        fsapiCache.set(host, cachedPromise);
      }
      fsapiInfo = await cachedPromise;
    }

    if (!avTransportUrl && !fsapiInfo) {
      const skippedName =
        cleanOptionalText(extractXmlTag(xml, 'friendlyName')) ?? host;
      logger?.debug(
        'ssdp',
        `Ignoring non-audio UPnP device "${skippedName}" (${location}) — no AVTransport or FSAPI`,
      );
      return null;
    }

    const rawFriendlyName =
      cleanOptionalText(extractXmlTag(xml, 'friendlyName')) ??
      fsapiInfo?.friendlyName ??
      `DLNA Renderer (${host})`;
    const model = cleanOptionalText(extractXmlTag(xml, 'modelName'));
    const manufacturer = cleanOptionalText(extractXmlTag(xml, 'manufacturer'));
    const udn = cleanOptionalText(extractXmlTag(xml, 'UDN'));

    // Strip ugly trailing 12-char MAC suffix on Frontier Silicon names when model matches
    const friendlyName =
      model &&
      rawFriendlyName.startsWith(model) &&
      /\s+[0-9a-f]{12}$/i.test(rawFriendlyName)
        ? rawFriendlyName.replace(/\s+[0-9a-f]{12}$/i, '').trim()
        : rawFriendlyName;

    const capabilities: DeviceCapabilities = {
      aac: true,
      opus: false,
      mp3: true,
      flac: true,
      wav: true,
      fsapi: Boolean(fsapiInfo),
      seek: Boolean(avTransportUrl),
      volume: Boolean(renderingControlUrl || fsapiInfo),
    };

    const device: CastDevice = {
      id: `dlna:${udn ?? `${host}:${port}`}`,
      name: friendlyName,
      protocol: 'dlna',
      host,
      port,
      manufacturer,
      model,
      online: true,
      standby: fsapiInfo?.standby,
      capabilities,
      dlna: avTransportUrl
        ? {
            location,
            avTransportUrl,
            renderingControlUrl,
            connectionManagerUrl,
            udn,
          }
        : undefined,
      fsapi: fsapiInfo
        ? {
            baseUrl: fsapiInfo.baseUrl,
            pin: fsapiPin,
          }
        : undefined,
    };

    logger?.info(
      'discovery',
      `Accepted DLNA device "${device.name}" (${host}:${port})`,
      {
        hasAvTransport: Boolean(avTransportUrl),
        hasFsapi: Boolean(fsapiInfo),
        model,
      },
    );

    return device;
  } catch (err) {
    logger?.debug('ssdp', `Failed to fetch XML ${location}`, err);
    return null;
  }
};

const checkTcpPort = (
  host: string,
  port: number,
  timeoutMs = 700,
): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });

export const discoverNetworkDevices = async (
  fsapiPin = '1234',
  timeoutMs = 1800,
  logger?: CastLogger,
): Promise<CastDevice[]> => {
  const startedAt = Date.now();
  const [ssdpLocations, mdnsRecords] = await Promise.all([
    discoverSsdpLocations(timeoutMs, logger),
    discoverMdnsServices(
      [
        '_googlecast._tcp.local',
        '_airplay._tcp.local',
        '_spotify-connect._tcp.local',
      ],
      timeoutMs,
      logger,
    ),
  ]);

  const devicesById = new Map<string, CastDevice>();
  const nonAudioServerHosts = new Set<string>();
  const fsapiCache = new Map<
    string,
    Promise<{
      baseUrl: string;
      friendlyName?: string;
      standby?: boolean;
    } | null>
  >();

  const candidateSsdp = ssdpLocations.filter((entry) => {
    // Skip Windows UPnP-Device-Host MediaServer shares immediately (never a DLNA audio renderer)
    if (
      /microsoft-windows/i.test(entry.server ?? '') &&
      (/mediaserver/i.test(entry.st ?? '') ||
        /upnphost\/udhisapi\.dll/i.test(entry.location))
    ) {
      nonAudioServerHosts.add(entry.host);
      return false;
    }
    return true;
  });

  const dlnaDevices = await Promise.all(
    candidateSsdp.map((entry) =>
      inspectDlnaLocation(
        entry.location,
        entry.host,
        fsapiPin,
        fsapiCache,
        logger,
        1200,
      ),
    ),
  );

  for (const device of dlnaDevices) {
    if (!device) continue;
    const existing = Array.from(devicesById.values()).find(
      (item) => item.protocol === 'dlna' && item.host === device.host,
    );
    if (existing) {
      existing.dlna = existing.dlna ?? device.dlna;
      existing.fsapi = existing.fsapi ?? device.fsapi;
      existing.standby = existing.standby ?? device.standby;
      existing.capabilities.fsapi =
        existing.capabilities.fsapi || device.capabilities.fsapi;
      existing.capabilities.seek =
        existing.capabilities.seek || device.capabilities.seek;
      existing.capabilities.volume =
        existing.capabilities.volume || device.capabilities.volume;
      if (device.dlna) {
        // Prefer the DMR descriptor metadata and stable UDN ID over bare /device FSAPI
        devicesById.delete(existing.id);
        existing.id = device.id;
        existing.port = device.port;
        existing.name = device.name;
        existing.model = device.model ?? existing.model;
        existing.manufacturer = device.manufacturer ?? existing.manufacturer;
        devicesById.set(existing.id, existing);
      }
    } else {
      devicesById.set(device.id, device);
    }
  }

  const spotifyHostsToProbe = new Set<string>();

  for (const record of mdnsRecords) {
    if (record.serviceType === '_googlecast._tcp.local') {
      const id = `cast:${record.txt.id ?? `${record.host}:${record.port}`}`;
      const friendlyName =
        record.txt.fn ??
        record.instanceName.replace(/\._googlecast\._tcp\.local$/i, '');
      const device: CastDevice = {
        id,
        name: friendlyName,
        protocol: 'cast',
        host: record.host,
        port: record.port || 8009,
        model: record.txt.md ?? 'Google Cast',
        manufacturer: 'Google',
        online: true,
        capabilities: {
          aac: true,
          opus: true,
          mp3: true,
          flac: true,
          wav: true,
          fsapi: false,
          seek: true,
          volume: true,
        },
      };
      devicesById.set(id, device);
      logger?.info(
        'discovery',
        `Accepted Chromecast "${device.name}" (${device.host})`,
      );
    } else if (record.serviceType === '_airplay._tcp.local') {
      const id = `airplay:${record.txt.deviceid ?? `${record.host}:${record.port}`}`;
      const friendlyName = record.instanceName.replace(
        /\._airplay\._tcp\.local$/i,
        '',
      );
      const device: CastDevice = {
        id,
        name: friendlyName,
        protocol: 'airplay',
        host: record.host,
        port: record.port || 7000,
        model: record.txt.model ?? 'AirPlay',
        manufacturer: 'Apple / AirPlay',
        online: true,
        capabilities: {
          aac: true,
          opus: false,
          mp3: true,
          flac: false,
          wav: false,
          fsapi: false,
          seek: true,
          volume: false,
        },
      };
      devicesById.set(id, device);
      logger?.info(
        'discovery',
        `Accepted AirPlay "${device.name}" (${device.host})`,
      );
    } else if (record.serviceType === '_spotify-connect._tcp.local') {
      const alreadyFound = Array.from(devicesById.values()).some(
        (item) => item.host === record.host,
      );
      if (!alreadyFound && !nonAudioServerHosts.has(record.host)) {
        spotifyHostsToProbe.add(record.host);
      }
    }
  }

  if (spotifyHostsToProbe.size > 0) {
    const probedList = await Promise.all(
      Array.from(spotifyHostsToProbe).map((host) => {
        logger?.debug(
          'discovery',
          `Probing Spotify Connect speaker ${host} for DLNA/FSAPI`,
        );
        return probeManualDeviceIp(host, fsapiPin, logger, 1000);
      }),
    );
    for (const probed of probedList) {
      if (probed) {
        devicesById.set(probed.id, probed);
      }
    }
  }

  const sorted = Array.from(devicesById.values()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  logger?.info(
    'discovery',
    `Discovery finished in ${Date.now() - startedAt}ms (${sorted.length} device(s))`,
    sorted.map((item) => ({
      name: item.name,
      protocol: item.protocol,
      host: item.host,
      fsapi: item.capabilities.fsapi,
      dlna: Boolean(item.dlna),
    })),
  );
  return sorted;
};

/**
 * Probes a manually specified IP address (useful when routers block multicast SSDP/mDNS).
 */
export const probeManualDeviceIp = async (
  rawIp: string,
  fsapiPin = '1234',
  logger?: CastLogger,
  timeoutMs = 1200,
): Promise<CastDevice | null> => {
  const host = rawIp
    .trim()
    .replace(/^https?:\/\//i, '')
    .split('/')[0];
  if (!host) return null;

  logger?.info('discovery', `Probing manual IP: ${host}`);
  const fsapiPromise = probeFsapiEndpoint(host, fsapiPin, logger, timeoutMs);
  const fsapiCache = new Map<
    string,
    Promise<{
      baseUrl: string;
      friendlyName?: string;
      standby?: boolean;
    } | null>
  >([[host, fsapiPromise]]);

  const commonDlnaUrls = [
    `http://${host}:8080/dd.xml`,
    `http://${host}:8080/description.xml`,
    `http://${host}:49152/description.xml`,
    `http://${host}:49152/MediaRenderer/desc.xml`,
    `http://${host}:1400/xml/device_description.xml`,
    `http://${host}:80/description.xml`,
  ];

  // Probe FSAPI, all common DLNA endpoints, Cast (8009), and AirPlay (7000) in parallel
  const [fsapiInfo, dlnaResults, hasCastPort, hasAirplayPort] =
    await Promise.all([
      fsapiPromise,
      Promise.all(
        commonDlnaUrls.map((url) =>
          inspectDlnaLocation(
            url,
            host,
            fsapiPin,
            fsapiCache,
            logger,
            timeoutMs,
          ),
        ),
      ),
      checkTcpPort(host, 8009, Math.min(700, timeoutMs)),
      checkTcpPort(host, 7000, Math.min(700, timeoutMs)),
    ]);

  const foundDlna = dlnaResults.find((item) => item && item.dlna);
  if (foundDlna) {
    if (fsapiInfo && !foundDlna.fsapi) {
      foundDlna.fsapi = { baseUrl: fsapiInfo.baseUrl, pin: fsapiPin };
      foundDlna.capabilities.fsapi = true;
    }
    return foundDlna;
  }

  if (fsapiInfo) {
    return {
      id: `dlna:fsapi:${host}`,
      name: fsapiInfo.friendlyName ?? `Network Audio Device (${host})`,
      protocol: 'dlna',
      host,
      port: 80,
      manufacturer: 'FSAPI Network Audio',
      online: true,
      standby: fsapiInfo.standby,
      capabilities: {
        aac: true,
        opus: false,
        mp3: true,
        flac: true,
        wav: true,
        fsapi: true,
        seek: true,
        volume: true,
      },
      fsapi: {
        baseUrl: fsapiInfo.baseUrl,
        pin: fsapiPin,
      },
    };
  }

  if (hasCastPort) {
    let name = `Chromecast (${host})`;
    let model = 'Google Cast';
    try {
      const infoRes = await fetchWithTimeout(
        `http://${host}:8008/setup/eureka_info`,
        {},
        1500,
      );
      if (infoRes.ok) {
        const info = (await infoRes.json()) as {
          name?: string;
          model_name?: string;
        };
        if (info.name) name = info.name;
        if (info.model_name) model = info.model_name;
      }
    } catch {
      // Keep default label
    }

    return {
      id: `cast:${host}:8009`,
      name,
      protocol: 'cast',
      host,
      port: 8009,
      model,
      manufacturer: 'Google',
      online: true,
      capabilities: {
        aac: true,
        opus: true,
        mp3: true,
        flac: true,
        wav: true,
        fsapi: false,
        seek: true,
        volume: true,
      },
    };
  }

  if (hasAirplayPort) {
    return {
      id: `airplay:${host}:7000`,
      name: `AirPlay (${host})`,
      protocol: 'airplay',
      host,
      port: 7000,
      model: 'AirPlay',
      manufacturer: 'Apple / AirPlay',
      online: true,
      capabilities: {
        aac: true,
        opus: false,
        mp3: true,
        flac: false,
        wav: false,
        fsapi: false,
        seek: true,
        volume: false,
      },
    };
  }

  logger?.warn('discovery', `No compatible device responded at ${host}`);
  return null;
};

export const quickCheckDeviceOnline = async (
  device: CastDevice,
): Promise<boolean> => {
  if (device.protocol === 'local') return true;
  return await checkTcpPort(device.host, device.port || 80, 600);
};
