import os from 'node:os';

const ipv4ToInt = (ip: string): number | null => {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
};

/**
 * Selects the local IPv4 address on the exact subnet matching `targetIp`.
 * Prevents sending WSL/Hyper-V/VPN addresses to LAN audio renderers.
 */
export const getLanIpForTarget = (targetIp?: string): string => {
  const interfaces = os.networkInterfaces();
  const candidates: { address: string; netmask: string; name: string }[] = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      candidates.push({
        address: entry.address,
        netmask: entry.netmask,
        name,
      });
    }
  }

  if (targetIp) {
    const targetInt = ipv4ToInt(targetIp);
    if (targetInt !== null) {
      for (const candidate of candidates) {
        const localInt = ipv4ToInt(candidate.address);
        const maskInt = ipv4ToInt(candidate.netmask);
        if (
          localInt !== null &&
          maskInt !== null &&
          (localInt & maskInt) === (targetInt & maskInt)
        ) {
          return candidate.address;
        }
      }
    }
  }

  // Prefer private RFC1918 LAN addresses over virtual/docker/VPN interfaces
  const preferred = candidates.find(
    (entry) =>
      !/vEthernet|WSL|Docker|VirtualBox|VMware|Tailscale|ZeroTier/i.test(
        entry.name,
      ) &&
      (entry.address.startsWith('192.168.') ||
        entry.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(entry.address)),
  );

  return preferred?.address ?? candidates[0]?.address ?? '127.0.0.1';
};

export const escapeXml = (input: string): string =>
  input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/**
 * Replaces illegal XML 1.0 control characters while preserving all valid Unicode
 * scripts (Latin, Polish, CJK, Hangul, Cyrillic, Arabic, emoji, etc.).
 */
export const sanitizeDeviceText = (input: string, maxLen = 256): string => {
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, maxLen);
};

export const unescapeXml = (input: string): string =>
  input
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');

export const extractXmlTag = (xml: string, tagName: string): string | null => {
  const regex = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`,
    'i',
  );
  const match = regex.exec(xml);
  return match ? unescapeXml(match[1].trim()) : null;
};

export const formatDlnaTime = (seconds: number): string => {
  const clamped = Math.max(
    0,
    Math.floor(Number.isFinite(seconds) ? seconds : 0),
  );
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

export const parseDlnaTime = (raw: string | null | undefined): number => {
  if (!raw || raw === 'NOT_IMPLEMENTED') return 0;
  const parts = raw.split(':').map((part) => Number(part));
  if (parts.length === 3 && parts.every((part) => Number.isFinite(part))) {
    const hoursSec = parts[0] * 3600;
    const minsSec = parts[1] * 60;
    return Math.max(0, hoursSec + minsSec + parts[2]);
  }
  return 0;
};

export const fetchWithTimeout = async (
  url: string,
  init: RequestInit = {},
  timeoutMs = 3000,
): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
};

export const resolveRelativeUrl = (baseUrl: string, path: string): string => {
  if (/^https?:\/\//i.test(path)) return path;
  return new URL(path, baseUrl).toString();
};
