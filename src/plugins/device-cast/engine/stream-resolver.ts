import { Mutex } from 'async-mutex';

import type {
  Innertube,
  Types,
  YT,
  YTMusic,
} from '\u0079\u006f\u0075\u0074\u0075\u0062\u0065i.js';

export type AudioCodecFamily = 'aac' | 'opus' | 'other';

export interface ResolvedAudioStream {
  videoId: string;
  url: string;
  mimeType: string;
  codecFamily: AudioCodecFamily;
  container: 'm4a' | 'webm' | 'mp4' | 'other';
  itag: number;
  bitrate: number;
  contentLength?: number;
  durationSec?: number;
  expiresAtMs: number;
  headers?: Record<string, string>;
  source?: 'chromium-capture' | 'web-remix-pot' | 'web-remix' | 'ios' | 'tv';
}

export interface ChromiumSessionAuth {
  poToken?: string;
  visitorData?: string;
  userAgent?: string;
}

export interface MediaStreamResolverOptions {
  fetchImpl?: typeof fetch;
  getCookies?: () => Promise<string | undefined> | string | undefined;
  onDebugLog?: (message: string, data?: unknown) => void;
}

const DEFAULT_EXPIRY_MS = 4 * 60 * 60 * 1000;
const EXPIRY_SAFETY_MARGIN_MS = 5 * 60 * 1000;

let evalShimInstalled = false;

export const parseCodecFamily = (mimeType: string): AudioCodecFamily => {
  const lower = mimeType.toLowerCase();
  if (lower.includes('mp4a') || lower.includes('aac')) return 'aac';
  if (lower.includes('opus')) return 'opus';
  return 'other';
};

export const parseContainer = (
  mimeType: string,
): 'm4a' | 'webm' | 'mp4' | 'other' => {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('audio/mp4')) return 'm4a';
  if (lower.startsWith('audio/webm')) return 'webm';
  if (lower.startsWith('video/mp4')) return 'mp4';
  return 'other';
};

export const parseUrlExpiry = (rawUrl: string): number => {
  try {
    const expireParam = new URL(rawUrl).searchParams.get('expire');
    if (expireParam) {
      const epochSec = Number(expireParam);
      if (Number.isFinite(epochSec) && epochSec > 0) {
        return epochSec * 1000;
      }
    }
  } catch {
    // Ignore malformed URLs and fall back to default TTL
  }
  return Date.now() + DEFAULT_EXPIRY_MS;
};

const ensurePotQueryParam = (rawUrl: string, poToken?: string): string => {
  if (!poToken) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has('pot')) {
      parsed.searchParams.set('pot', poToken);
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
};

export class MediaStreamResolver {
  private yt: Innertube | null = null;
  private initMutex = new Mutex();
  private lastCookie = '';
  private lastVisitorData = '';
  private streamCache = new Map<string, ResolvedAudioStream[]>();
  private capturedStreams = new Map<string, ResolvedAudioStream[]>();
  private sessionAuth: ChromiumSessionAuth = {};
  private readonly options: MediaStreamResolverOptions;

  constructor(options: MediaStreamResolverOptions = {}) {
    this.options = options;
  }

  /**
   * Stores real BotGuard PO token & visitorData observed from Chromium's
   * live web session.
   */
  public updateSessionAuth(auth: ChromiumSessionAuth): void {
    const changed =
      (auth.poToken && auth.poToken !== this.sessionAuth.poToken) ||
      (auth.visitorData && auth.visitorData !== this.sessionAuth.visitorData) ||
      (auth.userAgent && auth.userAgent !== this.sessionAuth.userAgent);

    if (auth.poToken) this.sessionAuth.poToken = auth.poToken;
    if (auth.visitorData) this.sessionAuth.visitorData = auth.visitorData;
    if (auth.userAgent) this.sessionAuth.userAgent = auth.userAgent;

    if (this.yt && this.sessionAuth.poToken) {
      this.yt.session.po_token = this.sessionAuth.poToken;
    }

    if (changed) {
      this.options.onDebugLog?.('Updated live Chromium session auth', {
        hasPoToken: Boolean(this.sessionAuth.poToken),
        poTokenLen: this.sessionAuth.poToken?.length ?? 0,
        hasVisitorData: Boolean(this.sessionAuth.visitorData),
      });
    }
  }

  public getSessionAuth(): ChromiumSessionAuth {
    return { ...this.sessionAuth };
  }

  /**
   * Records a live authenticated googlevideo.com audio stream directly captured
   * from Chromium's network stack for the currently playing track.
   */
  public recordCapturedStream(
    videoId: string,
    stream: ResolvedAudioStream,
  ): void {
    if (!videoId || !stream.url) return;
    const existing = this.capturedStreams.get(videoId) ?? [];
    const filtered = existing.filter((entry) => entry.itag !== stream.itag);
    filtered.push({ ...stream, videoId, source: 'chromium-capture' });
    filtered.sort((a, b) => b.bitrate - a.bitrate);

    if (this.capturedStreams.size >= 8 && !this.capturedStreams.has(videoId)) {
      const oldestKey = this.capturedStreams.keys().next().value;
      if (oldestKey) this.capturedStreams.delete(oldestKey);
    }
    this.capturedStreams.set(videoId, filtered);
    this.options.onDebugLog?.(`Captured Chromium audio stream for ${videoId}`, {
      itag: stream.itag,
      mime: stream.mimeType,
      contentLength: stream.contentLength,
    });
  }

  public clearCache(): void {
    this.streamCache.clear();
    this.capturedStreams.clear();
  }

  public dispose(): void {
    this.streamCache.clear();
    this.capturedStreams.clear();
    this.yt = null;
    this.lastCookie = '';
    this.lastVisitorData = '';
  }

  private async getInnertube(): Promise<Innertube> {
    return await this.initMutex.runExclusive(async () => {
      const cookie = (await this.options.getCookies?.()) ?? '';
      const visitorData = this.sessionAuth.visitorData ?? '';

      if (
        this.yt &&
        cookie === this.lastCookie &&
        visitorData === this.lastVisitorData
      ) {
        if (this.sessionAuth.poToken) {
          this.yt.session.po_token = this.sessionAuth.poToken;
        }
        return this.yt;
      }

      // Lazy-load Innertube only when actually resolving a track
      const {
        Innertube: InnertubeCtor,
        Platform,
        UniversalCache,
      } = await import('\u0079\u006f\u0075\u0074\u0075\u0062\u0065i.js');

      if (!evalShimInstalled) {
        evalShimInstalled = true;
        Platform.shim.eval = (
          data: Types.BuildScriptResult,
          env: Record<string, Types.VMPrimative>,
        ) => {
          const properties: string[] = [];

          if (env.n) {
            properties.push(`n: exportedVars.nFunction("${String(env.n)}")`);
          }

          if (env.sig) {
            properties.push(
              `sig: exportedVars.sigFunction("${String(env.sig)}")`,
            );
          }

          const code = `${data.output}\nreturn { ${properties.join(', ')} }`;
          // oxlint-disable-next-line typescript/no-unsafe-return,typescript/no-implied-eval,typescript/no-unsafe-call
          return new Function(code)();
        };
      }

      const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
      const yt = await InnertubeCtor.create({
        cache: new UniversalCache(false),
        cookie: cookie || undefined,
        visitor_data: visitorData || undefined,
        po_token: this.sessionAuth.poToken || undefined,
        generate_session_locally: true,
        fetch: fetchImpl,
      });

      if (this.sessionAuth.poToken) {
        yt.session.po_token = this.sessionAuth.poToken;
      }

      this.yt = yt;
      this.lastCookie = cookie;
      this.lastVisitorData = visitorData;
      return yt;
    });
  }

  private async extractFromInfo(
    yt: Innertube,
    videoId: string,
    info: YTMusic.TrackInfo | YT.VideoInfo,
    source: ResolvedAudioStream['source'],
    headers?: Record<string, string>,
    poToken?: string,
  ): Promise<ResolvedAudioStream[]> {
    const streamingData = info.streaming_data;
    if (!streamingData) return [];

    const adaptiveAudio = (streamingData.adaptive_formats ?? [])
      .filter((format) => format.has_audio && !format.has_video)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

    const progressiveAudio = (streamingData.formats ?? [])
      .filter((format) => format.has_audio)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

    // Order: highest-bitrate adaptive AAC first, then highest-bitrate adaptive Opus/other,
    // then progressive MP4 (itag 18, native AAC) as reliable BotGuard-free fallback.
    const orderedAdaptive = [
      ...adaptiveAudio.filter(
        (f) => parseCodecFamily(f.mime_type || '') === 'aac',
      ),
      ...adaptiveAudio.filter(
        (f) => parseCodecFamily(f.mime_type || '') !== 'aac',
      ),
    ];
    const candidateFormats = [...orderedAdaptive, ...progressiveAudio];

    const resolved: ResolvedAudioStream[] = [];
    for (const format of candidateFormats) {
      try {
        const rawUrl = await format.decipher(yt.session.player);
        if (!rawUrl) continue;
        const url = ensurePotQueryParam(rawUrl, poToken);

        const mimeType = format.mime_type || 'audio/mp4';
        resolved.push({
          videoId,
          url,
          mimeType,
          codecFamily: parseCodecFamily(mimeType),
          container: parseContainer(mimeType),
          itag: format.itag,
          bitrate: format.bitrate || format.average_bitrate || 0,
          contentLength:
            typeof format.content_length === 'number' &&
            format.content_length > 0
              ? format.content_length
              : undefined,
          durationSec:
            typeof format.approx_duration_ms === 'number' &&
            format.approx_duration_ms > 0
              ? Math.round(format.approx_duration_ms / 1000)
              : undefined,
          expiresAtMs: parseUrlExpiry(url),
          headers,
          source,
        });
      } catch {
        // Skip formats that fail deciphering
      }
    }

    return resolved;
  }

  private async probeByteRange(
    stream: ResolvedAudioStream,
    start: number,
    end: number,
  ): Promise<{ ok: boolean; status: number; totalSize?: number }> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    try {
      const res = await fetchImpl(stream.url, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          ...(stream.headers ?? {}),
          Range: `bytes=${start}-${end}`,
        },
      });
      const contentRange = res.headers.get('content-range');
      await res.body?.cancel().catch(() => {});

      let totalSize: number | undefined;
      if (contentRange) {
        const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
        if (match) {
          totalSize = Number(match[1]);
        }
      }

      if (res.status === 200 || res.status === 206) {
        return { ok: true, status: res.status, totalSize };
      }

      const urlWithRange = new URL(stream.url);
      urlWithRange.searchParams.set('range', `${start}-${end}`);
      const resQuery = await fetchImpl(urlWithRange.toString(), {
        method: 'GET',
        cache: 'no-store',
        headers: stream.headers,
      });
      await resQuery.body?.cancel().catch(() => {});
      return {
        ok: resQuery.status === 200 || resQuery.status === 206,
        status: resQuery.status,
        totalSize,
      };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  private async verifyStreamReadable(
    stream: ResolvedAudioStream,
  ): Promise<boolean> {
    // 1. Probe initial 64 KB window (also discovers exact Content-Range total size for progressive streams)
    const startProbe = await this.probeByteRange(stream, 0, 65_535);
    if (!startProbe.ok) {
      this.options.onDebugLog?.(
        `Stream probe failed at start (itag ${stream.itag})`,
        {
          status: startProbe.status,
          mime: stream.mimeType,
        },
      );
      return false;
    }

    if (
      !stream.contentLength &&
      startProbe.totalSize &&
      Number.isFinite(startProbe.totalSize) &&
      startProbe.totalSize > 0
    ) {
      stream.contentLength = startProbe.totalSize;
    }

    // 2. Probe near the end of the track to reject BotGuard-gated adaptive streams
    //    that allow only the first 64 KB / 1 MB preview and return 403 past that.
    const totalSize = stream.contentLength ?? 0;
    const tailStart = totalSize > 131_072 ? totalSize - 65_536 : 1_200_000;
    const tailEnd = totalSize > 131_072 ? totalSize - 1 : 1_265_535;

    if (totalSize === 0 || totalSize > 131_072) {
      const endProbe = await this.probeByteRange(stream, tailStart, tailEnd);
      if (!endProbe.ok) {
        this.options.onDebugLog?.(
          `Stream probe rejected past preview (itag ${stream.itag})`,
          {
            startStatus: startProbe.status,
            endStatus: endProbe.status,
            totalKb: totalSize ? Math.round(totalSize / 1024) : 0,
            mime: stream.mimeType,
          },
        );
        return false;
      }
    }

    return true;
  }

  public async resolveAudioStreams(
    videoId: string,
    forceRefresh = false,
  ): Promise<ResolvedAudioStream[]> {
    const now = Date.now();

    // 1. Highest priority: live authenticated audio stream captured directly from Chromium session
    const captured = this.capturedStreams.get(videoId);
    if (
      captured &&
      captured.length > 0 &&
      captured.some(
        (entry) => entry.expiresAtMs - EXPIRY_SAFETY_MARGIN_MS > now,
      )
    ) {
      const validCaptured: ResolvedAudioStream[] = [];
      for (const candidate of captured) {
        if (candidate.expiresAtMs - EXPIRY_SAFETY_MARGIN_MS <= now) continue;
        if (await this.verifyStreamReadable(candidate)) {
          validCaptured.push(candidate);
        }
      }
      if (validCaptured.length > 0) {
        this.options.onDebugLog?.(
          `Using live Chromium-captured stream for ${videoId}`,
          {
            itag: validCaptured[0].itag,
            mime: validCaptured[0].mimeType,
          },
        );
        return validCaptured;
      }
    }

    // 2. Cached resolved streams
    const cached = this.streamCache.get(videoId);
    if (
      !forceRefresh &&
      cached &&
      cached.length > 0 &&
      cached.every((entry) => entry.expiresAtMs - EXPIRY_SAFETY_MARGIN_MS > now)
    ) {
      return cached;
    }

    const yt = await this.getInnertube();
    const webHeaders: Record<string, string> = {
      Origin: 'https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com',
      Referer: 'https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com/',
      ...(this.sessionAuth.userAgent
        ? { 'User-Agent': this.sessionAuth.userAgent }
        : {}),
    };

    const poToken = this.sessionAuth.poToken;
    const strategies: {
      label: string;
      source: ResolvedAudioStream['source'];
      run: () => Promise<YTMusic.TrackInfo | YT.VideoInfo>;
      headers?: Record<string, string>;
      pot?: string;
    }[] = [
      {
        label: poToken ? 'WEB_REMIX+ChromiumPOT' : 'WEB_REMIX',
        source: poToken ? 'web-remix-pot' : 'web-remix',
        run: () => yt.music.getInfo(videoId),
        headers: webHeaders,
        pot: poToken,
      },
      {
        label: 'TV_EMBEDDED',
        source: 'tv',
        run: () => yt.getBasicInfo(videoId, { client: 'TV_EMBEDDED' }),
        headers: webHeaders,
      },
      {
        label: 'IOS',
        source: 'ios',
        run: () => yt.getBasicInfo(videoId, { client: 'IOS' }),
      },
    ];

    let resolved: ResolvedAudioStream[] = [];
    const errors: string[] = [];

    for (const strategy of strategies) {
      try {
        const info = await strategy.run();
        const streams = await this.extractFromInfo(
          yt,
          videoId,
          info,
          strategy.source,
          strategy.headers,
          strategy.pot,
        );
        if (streams.length === 0) {
          errors.push(
            `${strategy.label}: no audio formats (${info.playability_status?.status ?? 'unknown'})`,
          );
          continue;
        }

        const readableStreams: ResolvedAudioStream[] = [];
        let opusFailed = false;
        for (const candidate of streams) {
          // If the highest-bitrate adaptive Opus stream (251) failed BotGuard, skip lower Opus variants (250, 249)
          if (
            opusFailed &&
            candidate.codecFamily === 'opus' &&
            candidate.container === 'webm'
          ) {
            continue;
          }
          if (await this.verifyStreamReadable(candidate)) {
            readableStreams.push(candidate);
            if (candidate.codecFamily === 'aac') break;
          } else if (
            candidate.codecFamily === 'opus' &&
            candidate.container === 'webm'
          ) {
            opusFailed = true;
          }
        }

        if (readableStreams.length > 0) {
          this.options.onDebugLog?.(
            `Resolved stream via ${strategy.label} for ${videoId}`,
            {
              itag: readableStreams[0].itag,
              mime: readableStreams[0].mimeType,
              hasPoToken: Boolean(strategy.pot),
            },
          );
          resolved = readableStreams;
          break;
        }

        errors.push(`${strategy.label}: stream rejected (403)`);
      } catch (err) {
        errors.push(
          `${strategy.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (resolved.length === 0) {
      throw new Error(
        `Could not resolve readable audio stream for ${videoId} (play track for 1s in Pear Desktop first so Chromium captures PO token). Details: ${errors.join('; ')}`,
      );
    }

    if (this.streamCache.size >= 8) {
      const oldestKey = this.streamCache.keys().next().value;
      if (oldestKey) {
        this.streamCache.delete(oldestKey);
      }
    }
    this.streamCache.set(videoId, resolved);

    return resolved;
  }

  public async pickBestStream(
    videoId: string,
    preferredCodecs: AudioCodecFamily[] = ['aac', 'opus', 'other'],
    forceRefresh = false,
  ): Promise<ResolvedAudioStream> {
    const streams = await this.resolveAudioStreams(videoId, forceRefresh);

    for (const codec of preferredCodecs) {
      const match = streams.find((stream) => stream.codecFamily === codec);
      if (match) return match;
    }

    return streams[0];
  }
}
