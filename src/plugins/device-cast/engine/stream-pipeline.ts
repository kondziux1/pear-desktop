import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { getLanIpForTarget, sanitizeDeviceText } from './network';

import type { CastLogger } from './logger';
import type {
  AudioCodecFamily,
  MediaStreamResolver,
  ResolvedAudioStream,
} from './stream-resolver';
import type {
  CastDevice,
  CastTrack,
  PreparedMedia,
  TranscodingTier,
} from './types';

const MAX_CACHED_FILES = 3;
const MAX_CACHED_ARTWORKS = 4;
const MAX_ARTWORK_BYTES = 2 * 1024 * 1024;
const MAX_EMBEDDED_APIC_BYTES = 32 * 1024;
const STREAM_HIGH_WATER_MARK = 64 * 1024;
const UPSTREAM_RANGE_CHUNK_BYTES = 1024 * 1024;

interface CachedArtEntry {
  token: string;
  videoId: string;
  data: Buffer;
  lastUsedMs: number;
}

interface CachedFileEntry {
  token: string;
  cacheKey: string;
  filePath: string;
  mimeType: string;
  ext: string;
  size: number;
  bitrate?: number;
  tier: TranscodingTier;
  dlnaFeatures: string;
  lastUsedMs: number;
  activeStreams: number;
}

interface ProxyStreamEntry {
  token: string;
  upstreamUrl: string;
  upstreamHeaders?: Record<string, string>;
  mimeType: string;
  contentLength?: number;
  ext: string;
  dlnaFeatures: string;
  createdAtMs: number;
}

export interface StreamPipelineOptions {
  httpPort?: number;
  ffmpegPath?: string;
  cacheDir?: string;
  resolver: MediaStreamResolver;
  fetchImpl?: typeof fetch;
  logger?: CastLogger;
}

const DLNA_FEATURES_MP3 =
  'DLNA.ORG_PN=MP3;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
const DLNA_FEATURES_AAC =
  'DLNA.ORG_PN=AAC_ISO_320;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
const DLNA_FEATURES_GENERIC =
  'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
const DLNA_FEATURES_JPEG =
  'DLNA.ORG_PN=JPEG_SM;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=00f00000000000000000000000000000';

const buildThumbnailCandidates = (
  rawUrl: string | undefined,
  videoId: string,
): string[] => {
  const urls: string[] = [];
  if (rawUrl) {
    // Request crisp square 500x500 artwork from Google usercontent instead of tiny 60x60/120x120 thumbs
    const upgraded = rawUrl.replace(/=w\d+-h\d+[^&]*/i, '=w500-h500-l90-rj');
    if (upgraded !== rawUrl) {
      urls.push(upgraded);
    }
    urls.push(rawUrl);
  }
  if (videoId) {
    urls.push(
      `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`,
    );
  }
  return urls;
};

const isBaselineJpegBytes = (buf: Buffer): boolean =>
  buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;

const buildMetadataArgs = (track?: CastTrack): string[] => {
  if (!track) return [];
  const args: string[] = [];
  const pushMeta = (key: string, val: string | undefined) => {
    const cleaned = val ? sanitizeDeviceText(val) : '';
    if (!cleaned) return;
    args.push('-metadata', `${key}=${cleaned}`);
  };
  pushMeta('title', track.title);
  pushMeta('artist', track.artist);
  pushMeta('album_artist', track.artist);
  pushMeta('album', track.album || 'Pear Desktop');
  pushMeta('genre', track.genre || 'Music');
  pushMeta('comment', 'Pear Desktop');
  if (typeof track.trackNumber === 'number' && track.trackNumber > 0) {
    pushMeta('track', String(track.trackNumber));
  }
  return args;
};

const checkFfmpegWorks = (cmd: string): Promise<boolean> =>
  new Promise((resolve) => {
    const proc = spawn(cmd, ['-version'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    proc.once('error', () => resolve(false));
    proc.once('close', (code) => resolve(code === 0));
  });

const killProcessSafely = (proc: ChildProcess): void => {
  if (proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already exited
      }
    }
  }, 500);
  killTimer.unref?.();
};

const lowerProcessPriority = (pid: number | undefined): void => {
  if (!pid) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Setting priority may be restricted on some platforms
  }
};

export class StreamPipeline {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly desiredPort: number;
  private readonly cacheDir: string;
  private readonly resolver: MediaStreamResolver;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: CastLogger;
  private configuredFfmpegPath?: string;
  private resolvedFfmpegBin: string | null | undefined = undefined;

  private fileCache = new Map<string, CachedFileEntry>();
  private tokenToFile = new Map<string, CachedFileEntry>();
  private artByVideoId = new Map<string, CachedArtEntry>();
  private tokenToArt = new Map<string, CachedArtEntry>();
  private proxyEntries = new Map<string, ProxyStreamEntry>();
  private inFlightJobs = new Map<
    string,
    { promise: Promise<CachedFileEntry>; abort: () => void }
  >();
  private activeChildProcesses = new Set<ChildProcess>();

  constructor(options: StreamPipelineOptions) {
    this.desiredPort = options.httpPort ?? 0;
    this.configuredFfmpegPath = options.ffmpegPath;
    this.cacheDir =
      options.cacheDir ?? path.join(os.tmpdir(), 'pear-device-cast');
    this.resolver = options.resolver;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
  }

  public setFfmpegPath(ffmpegPath?: string): void {
    this.configuredFfmpegPath = ffmpegPath;
    this.resolvedFfmpegBin = undefined;
  }

  public async detectFfmpeg(): Promise<string | null> {
    if (this.resolvedFfmpegBin !== undefined) {
      return this.resolvedFfmpegBin;
    }

    const candidates = [
      ...(this.configuredFfmpegPath ? [this.configuredFfmpegPath] : []),
      'ffmpeg',
      ...(process.platform === 'win32'
        ? [
            'C:\\ffmpeg\\bin\\ffmpeg.exe',
            'C:\\etc\\ffmpeg\\bin\\ffmpeg.exe',
            'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
          ]
        : [
            '/usr/bin/ffmpeg',
            '/usr/local/bin/ffmpeg',
            '/opt/homebrew/bin/ffmpeg',
          ]),
    ];

    for (const candidate of candidates) {
      if (await checkFfmpegWorks(candidate)) {
        this.resolvedFfmpegBin = candidate;
        this.logger?.info('stream', `Detected native ffmpeg: ${candidate}`);
        return candidate;
      }
    }

    this.resolvedFfmpegBin = null;
    this.logger?.warn(
      'stream',
      'No native ffmpeg found; falling back to direct HTTP proxy',
    );
    return null;
  }

  public async ensureServerRunning(): Promise<number> {
    if (this.server && this.boundPort > 0) {
      return this.boundPort;
    }

    await fsp.mkdir(this.cacheDir, { recursive: true });

    const server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });
    server.keepAliveTimeout = 10_000;
    server.headersTimeout = 15_000;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.desiredPort, '0.0.0.0', () => {
        server.off('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    this.server = server;
    this.logger?.info(
      'stream',
      `LAN HTTP audio server listening on 0.0.0.0:${this.boundPort}`,
    );
    return this.boundPort;
  }

  public async stopServer(): Promise<void> {
    this.cancelAllJobs();

    if (this.server) {
      const serverToClose = this.server;
      this.server = null;
      this.boundPort = 0;
      await new Promise<void>((resolve) => {
        serverToClose.close(() => resolve());
      });
    }

    await this.clearDiskCache();
  }

  public cancelAllJobs(keepCacheKey?: string): void {
    for (const [key, job] of this.inFlightJobs.entries()) {
      if (key === keepCacheKey) continue;
      job.abort();
      this.inFlightJobs.delete(key);
    }
  }

  public async clearDiskCache(): Promise<void> {
    const entries = Array.from(this.fileCache.values());
    this.fileCache.clear();
    this.tokenToFile.clear();
    this.artByVideoId.clear();
    this.tokenToArt.clear();
    this.proxyEntries.clear();

    await Promise.all(
      entries.map((entry) =>
        fsp.rm(entry.filePath, { force: true }).catch(() => {}),
      ),
    );
  }

  /**
   * Selects the lowest-CPU tier compatible with the target device:
   * - Tier 0: Zero-copy HTTP byte-proxy (0% CPU) for Chromecast & AirPlay
   * - Tier 1: Lossless M4A faststart remux (-c:a copy, <0.5% CPU) for AAC-capable DLNA
   * - Tier 2: Single-threaded, below-normal-priority MP3 transcode for MP3-only DLNA or Opus sources
   */
  public async prepareMedia(
    videoId: string,
    device: CastDevice,
    preferredFormat: 'auto' | 'aac' | 'mp3',
    forceTier?: TranscodingTier,
    track?: CastTrack,
  ): Promise<PreparedMedia> {
    const port = await this.ensureServerRunning();
    const lanIp = getLanIpForTarget(device.host);

    const desiredTier = this.chooseTier(device, preferredFormat, forceTier);
    this.logger?.info(
      'stream',
      `Preparing media for ${device.name} (${device.host}) via LAN IP ${lanIp}:${port}`,
      { videoId, desiredTier, preferredFormat },
    );

    const ffmpegBin = desiredTier === 0 ? null : await this.detectFfmpeg();

    // Download & normalize baseline JPEG artwork in parallel (0ms added latency)
    const artPromise = this.prepareArtwork(
      videoId,
      track?.thumbnailUrl,
      ffmpegBin ?? (await this.detectFfmpeg()),
    );

    if (desiredTier === 0) {
      const codecOrder: AudioCodecFamily[] =
        device.protocol === 'cast'
          ? ['opus', 'aac', 'other']
          : ['aac', 'other', 'opus'];
      const [stream, art] = await Promise.all([
        this.resolver.pickBestStream(videoId, codecOrder),
        artPromise,
      ]);
      const media = this.registerZeroCopyProxy(stream, lanIp, port);
      if (art) {
        media.albumArtUrl = `http://${lanIp}:${port}/art/${art.token}.jpg`;
      }
      return media;
    }

    if (!ffmpegBin) {
      const [stream, art] = await Promise.all([
        this.resolver.pickBestStream(videoId, ['aac', 'other', 'opus']),
        artPromise,
      ]);
      const media = this.registerZeroCopyProxy(stream, lanIp, port);
      if (art) {
        media.albumArtUrl = `http://${lanIp}:${port}/art/${art.token}.jpg`;
      }
      return media;
    }

    const mode = desiredTier === 1 ? 'm4a-remux' : 'mp3-192';
    const cacheKey = `${videoId}:${mode}`;

    const existing = this.fileCache.get(cacheKey);
    if (existing && fs.existsSync(existing.filePath)) {
      existing.lastUsedMs = Date.now();
      const art = await artPromise;
      return {
        url: `http://${lanIp}:${port}/stream/${existing.token}.${existing.ext}`,
        mimeType: existing.mimeType,
        tier: existing.tier,
        contentLength: existing.size,
        bitrate: existing.bitrate,
        formatExt: existing.ext,
        dlnaFeatures: existing.dlnaFeatures,
        albumArtUrl: art
          ? `http://${lanIp}:${port}/art/${art.token}.jpg`
          : undefined,
      };
    }

    const inFlight = this.inFlightJobs.get(cacheKey);
    if (inFlight) {
      const [entry, art] = await Promise.all([inFlight.promise, artPromise]);
      return {
        url: `http://${lanIp}:${port}/stream/${entry.token}.${entry.ext}`,
        mimeType: entry.mimeType,
        tier: entry.tier,
        contentLength: entry.size,
        bitrate: entry.bitrate,
        formatExt: entry.ext,
        dlnaFeatures: entry.dlnaFeatures,
        albumArtUrl: art
          ? `http://${lanIp}:${port}/art/${art.token}.jpg`
          : undefined,
      };
    }

    const preferredCodecs: AudioCodecFamily[] =
      desiredTier === 1 ? ['aac', 'opus', 'other'] : ['aac', 'opus', 'other'];
    const stream = await this.resolver.pickBestStream(videoId, preferredCodecs);

    // If Chromium captured WebM/Opus (itag 251) and we are casting to DLNA, transcode to MP3 192k (Tier 2)
    const actualTier: TranscodingTier =
      desiredTier === 1 && stream.codecFamily !== 'aac' ? 2 : desiredTier;

    const entry = await this.runFfmpegJob(
      ffmpegBin,
      cacheKey,
      stream,
      actualTier,
      track,
      artPromise,
      !device.capabilities.fsapi,
    );
    const art = await artPromise;

    return {
      url: `http://${lanIp}:${port}/stream/${entry.token}.${entry.ext}`,
      mimeType: entry.mimeType,
      tier: entry.tier,
      contentLength: entry.size,
      bitrate: entry.bitrate,
      formatExt: entry.ext,
      dlnaFeatures: entry.dlnaFeatures,
      albumArtUrl: art
        ? `http://${lanIp}:${port}/art/${art.token}.jpg`
        : undefined,
    };
  }

  private async prepareArtwork(
    videoId: string,
    thumbnailUrl: string | undefined,
    ffmpegBin: string | null,
  ): Promise<CachedArtEntry | null> {
    const cached = this.artByVideoId.get(videoId);
    if (cached) {
      cached.lastUsedMs = Date.now();
      return cached;
    }

    const candidates = buildThumbnailCandidates(thumbnailUrl, videoId);
    let rawBuffer: Buffer | null = null;

    for (const url of candidates) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const res = await this.fetchImpl(url, {
            method: 'GET',
            cache: 'no-store',
            signal: controller.signal,
          });
          if (!res.ok) continue;
          const arr = await res.arrayBuffer();
          if (arr.byteLength > 100 && arr.byteLength <= MAX_ARTWORK_BYTES) {
            rawBuffer = Buffer.from(arr);
            break;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Try next thumbnail candidate
      }
    }

    if (!rawBuffer) return null;

    let jpegBuffer: Buffer | null = null;
    if (ffmpegBin) {
      jpegBuffer = await this.normalizeToBaselineJpeg(ffmpegBin, rawBuffer);
    }
    if (!jpegBuffer && isBaselineJpegBytes(rawBuffer)) {
      jpegBuffer = rawBuffer;
    }
    if (!jpegBuffer) return null;

    const entry: CachedArtEntry = {
      token: crypto.randomBytes(10).toString('hex'),
      videoId,
      data: jpegBuffer,
      lastUsedMs: Date.now(),
    };

    if (this.artByVideoId.size >= MAX_CACHED_ARTWORKS) {
      let oldest: CachedArtEntry | null = null;
      for (const candidate of this.artByVideoId.values()) {
        if (!oldest || candidate.lastUsedMs < oldest.lastUsedMs) {
          oldest = candidate;
        }
      }
      if (oldest) {
        this.artByVideoId.delete(oldest.videoId);
        this.tokenToArt.delete(oldest.token);
      }
    }

    this.artByVideoId.set(videoId, entry);
    this.tokenToArt.set(entry.token, entry);
    this.logger?.debug(
      'stream',
      `Prepared baseline JPEG artwork for ${videoId} (${Math.round(jpegBuffer.length / 1024)} KB)`,
    );
    return entry;
  }

  private normalizeToBaselineJpeg(
    ffmpegBin: string,
    input: Buffer,
  ): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const proc = spawn(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-threads',
          '1',
          '-i',
          'pipe:0',
          '-frames:v',
          '1',
          '-vf',
          'scale=480:480:force_original_aspect_ratio=decrease',
          '-pix_fmt',
          'yuvj420p',
          '-q:v',
          '4',
          '-f',
          'mjpeg',
          'pipe:1',
        ],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
      lowerProcessPriority(proc.pid);

      const chunks: Buffer[] = [];
      let totalLen = 0;

      const timer = setTimeout(() => {
        killProcessSafely(proc);
        resolve(null);
      }, 4000);
      timer.unref?.();

      proc.stdout?.on('data', (chunk: Buffer) => {
        totalLen += chunk.length;
        if (totalLen <= MAX_ARTWORK_BYTES) {
          chunks.push(chunk);
        }
      });

      proc.once('error', () => {
        clearTimeout(timer);
        resolve(null);
      });

      proc.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length > 0) {
          resolve(Buffer.concat(chunks));
        } else {
          resolve(null);
        }
      });

      proc.stdin?.on('error', () => {});
      proc.stdin?.end(input);
    });
  }

  private chooseTier(
    device: CastDevice,
    preferredFormat: 'auto' | 'aac' | 'mp3',
    forceTier?: TranscodingTier,
  ): TranscodingTier {
    if (forceTier !== undefined) return forceTier;
    if (device.protocol === 'cast') return 0;
    if (device.protocol === 'airplay') return 0;

    if (preferredFormat === 'mp3') return 2;
    if (preferredFormat === 'aac') return 1;
    // FSAPI-enabled DLNA renderers (e.g. NSPlayer-based embedded DMRs) advertise
    // audio/mp4 in GetProtocolInfo but can deadlock AVTransport on HTTP M4A;
    // MP3 192k plays instantaneously with full seek + ID3v2.3 + LAN JPEG artwork support.
    if (device.capabilities.fsapi) return 2;
    return device.capabilities.aac ? 1 : 2;
  }

  private registerZeroCopyProxy(
    stream: ResolvedAudioStream,
    lanIp: string,
    port: number,
  ): PreparedMedia {
    if (this.proxyEntries.size >= 4) {
      const oldest = this.proxyEntries.keys().next().value;
      if (oldest) this.proxyEntries.delete(oldest);
    }

    const token = crypto.randomBytes(10).toString('hex');
    const isWebm = stream.container === 'webm';
    const isVideoMp4 = stream.container === 'mp4';
    const ext = isWebm ? 'webm' : isVideoMp4 ? 'mp4' : 'm4a';
    const mimeType = isWebm
      ? 'audio/webm'
      : isVideoMp4
        ? 'video/mp4'
        : 'audio/mp4';
    const dlnaFeatures = isWebm ? DLNA_FEATURES_GENERIC : DLNA_FEATURES_AAC;

    this.proxyEntries.set(token, {
      token,
      upstreamUrl: stream.url,
      upstreamHeaders: stream.headers,
      mimeType,
      contentLength: stream.contentLength,
      ext,
      dlnaFeatures,
      createdAtMs: Date.now(),
    });

    return {
      url: `http://${lanIp}:${port}/proxy/${token}.${ext}`,
      mimeType,
      tier: 0,
      contentLength: stream.contentLength,
      formatExt: ext,
      dlnaFeatures,
    };
  }

  private runFfmpegJob(
    ffmpegBin: string,
    cacheKey: string,
    stream: ResolvedAudioStream,
    tier: TranscodingTier,
    track?: CastTrack,
    artPromise?: Promise<CachedArtEntry | null>,
    allowEmbeddedArt = true,
  ): Promise<CachedFileEntry> {
    const token = crypto.randomBytes(10).toString('hex');
    const isRemux = tier === 1;
    const ext = isRemux ? 'm4a' : 'mp3';
    const mimeType = isRemux ? 'audio/mp4' : 'audio/mpeg';
    const dlnaFeatures = isRemux ? DLNA_FEATURES_AAC : DLNA_FEATURES_MP3;
    const finalPath = path.join(this.cacheDir, `${token}.${ext}`);
    const partPath = `${finalPath}.part`;
    const srcTempPath = `${finalPath}.src`;
    const artTempPath = `${finalPath}.jpg`;

    let aborted = false;
    let proc: ChildProcess | null = null;
    const downloadAbort = new AbortController();

    const spawnFfmpeg = (args: string[]): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (aborted) {
          reject(new Error('Audio preparation cancelled'));
          return;
        }

        const stderrChunks: string[] = [];
        proc = spawn(ffmpegBin, args, {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
        this.activeChildProcesses.add(proc);
        lowerProcessPriority(proc.pid);

        proc.stderr?.on('data', (chunk: Buffer) => {
          if (stderrChunks.length < 8) {
            stderrChunks.push(chunk.toString('utf8'));
          }
        });

        proc.once('error', (err) => {
          this.activeChildProcesses.delete(proc!);
          reject(err);
        });

        proc.once('close', (code) => {
          this.activeChildProcesses.delete(proc!);
          if (aborted) {
            reject(new Error('Audio preparation cancelled'));
            return;
          }
          if (code === 0) {
            resolve();
          } else {
            reject(
              new Error(
                `ffmpeg exited with code ${String(code)}: ${stderrChunks.join('').trim()}`,
              ),
            );
          }
        });
      });

    const buildFfmpegArgs = (includeArtwork: boolean): string[] => {
      const metaArgs = buildMetadataArgs(track);
      if (isRemux) {
        // Keep Tier 1 M4A strictly single-stream audio/mp4 (-f mp4 -vn) with full MP4 text tags.
        // Embedded MJPEG video/attached_pic tracks cause Frontier Silicon NSPlayer DMRs to stall;
        // cover art for M4A is delivered via LAN HTTP baseline JPEG in DIDL-Lite upnp:albumArtURI.
        return [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-threads',
          '1',
          '-i',
          srcTempPath,
          '-vn',
          '-sn',
          '-dn',
          '-c:a',
          'copy',
          ...metaArgs,
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          '-y',
          partPath,
        ];
      }

      if (includeArtwork) {
        return [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-threads',
          '1',
          '-i',
          srcTempPath,
          '-i',
          artTempPath,
          '-map',
          '0:a:0',
          '-map',
          '1:v:0',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '192k',
          '-ar',
          '44100',
          '-ac',
          '2',
          '-c:v',
          'copy',
          '-id3v2_version',
          '3',
          '-metadata:s:v',
          'title=Album cover',
          '-metadata:s:v',
          'comment=Cover (front)',
          ...metaArgs,
          '-f',
          'mp3',
          '-y',
          partPath,
        ];
      }
      return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-threads',
        '1',
        '-i',
        srcTempPath,
        '-vn',
        '-sn',
        '-dn',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '192k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-id3v2_version',
        '3',
        ...metaArgs,
        '-f',
        'mp3',
        '-y',
        partPath,
      ];
    };

    const promise = (async () => {
      const startedAt = Date.now();
      await fsp.mkdir(this.cacheDir, { recursive: true });
      this.logger?.info(
        'ffmpeg',
        `Downloading source (${stream.source ?? 'resolver'}: ${stream.container}/${stream.codecFamily}, itag ${stream.itag})`,
        { videoId: stream.videoId, bitrate: stream.bitrate },
      );

      const [downloadedBytes, artEntry] = await Promise.all([
        this.downloadUpstreamRangedToFile(
          stream,
          srcTempPath,
          downloadAbort.signal,
        ),
        artPromise ?? Promise.resolve(null),
      ]);

      if (aborted) {
        throw new Error('Audio preparation cancelled');
      }

      if (downloadedBytes < 1024) {
        throw new Error(
          `Downloaded audio source is too small (${downloadedBytes} bytes) — upstream likely returned an empty/cached stub`,
        );
      }

      let hasArtFile = false;
      // On Frontier Silicon radios (fsapi), cover art is fetched cleanly via LAN HTTP upnp:albumArtURI
      // by FSL IR/0.1; omitting oversized APIC frames keeps the MP3 ID3v2.3 header tiny (<512 B)
      // so NSPlayer/8.0.0.3801 immediately finds the audio sync word without header buffer crashes.
      if (
        allowEmbeddedArt &&
        !isRemux &&
        artEntry?.data.length &&
        artEntry.data.length <= MAX_EMBEDDED_APIC_BYTES
      ) {
        try {
          await fsp.writeFile(artTempPath, artEntry.data);
          hasArtFile = true;
        } catch {
          hasArtFile = false;
        }
      }

      this.logger?.info(
        'ffmpeg',
        `Starting Tier ${tier} (${isRemux ? 'copy remux' : 'mp3 192k, 1 thread'}) for ${stream.videoId}`,
        {
          downloadMs: Date.now() - startedAt,
          downloadedKb: Math.round(downloadedBytes / 1024),
          embeddedArt: hasArtFile,
        },
      );

      if (hasArtFile) {
        try {
          await spawnFfmpeg(buildFfmpegArgs(true));
        } catch (artErr) {
          if (aborted) throw artErr;
          this.logger?.warn(
            'ffmpeg',
            'Retrying audio tag remux without embedded cover image',
            artErr,
          );
          await spawnFfmpeg(buildFfmpegArgs(false));
        }
      } else {
        await spawnFfmpeg(buildFfmpegArgs(false));
      }

      await fsp.rename(partPath, finalPath);
      const stat = await fsp.stat(finalPath);
      this.logger?.info(
        'ffmpeg',
        `Prepared ${ext.toUpperCase()} (${Math.round(stat.size / 1024)} KB) in ${Date.now() - startedAt}ms`,
        { tier, token, embeddedArt: hasArtFile },
      );

      const entry: CachedFileEntry = {
        token,
        cacheKey,
        filePath: finalPath,
        mimeType,
        ext,
        size: stat.size,
        bitrate: isRemux ? stream.bitrate : 192_000,
        tier,
        dlnaFeatures,
        lastUsedMs: Date.now(),
        activeStreams: 0,
      };

      this.fileCache.set(cacheKey, entry);
      this.tokenToFile.set(token, entry);
      await this.enforceCacheLimit(cacheKey);
      return entry;
    })()
      .catch(async (err: unknown) => {
        await fsp.rm(partPath, { force: true }).catch(() => {});
        await fsp.rm(finalPath, { force: true }).catch(() => {});
        throw err;
      })
      .finally(async () => {
        await fsp.rm(srcTempPath, { force: true }).catch(() => {});
        await fsp.rm(artTempPath, { force: true }).catch(() => {});
        this.inFlightJobs.delete(cacheKey);
      });

    this.inFlightJobs.set(cacheKey, {
      promise,
      abort: () => {
        aborted = true;
        downloadAbort.abort();
        if (proc) {
          killProcessSafely(proc);
        }
      },
    });

    return promise;
  }

  private async downloadUpstreamRangedToFile(
    stream: ResolvedAudioStream,
    destPath: string,
    signal: AbortSignal,
  ): Promise<number> {
    const fileWriter = fs.createWriteStream(destPath, {
      highWaterMark: STREAM_HIGH_WATER_MARK,
    });

    try {
      let offset = 0;
      let totalSize = stream.contentLength ?? 0;
      let useQueryRange = false;

      while (!signal.aborted) {
        const rangeEnd =
          totalSize > 0
            ? Math.min(offset + UPSTREAM_RANGE_CHUNK_BYTES - 1, totalSize - 1)
            : offset + UPSTREAM_RANGE_CHUNK_BYTES - 1;

        const fetchChunk = async (byQuery: boolean): Promise<Response> => {
          if (byQuery) {
            const urlObj = new URL(stream.url);
            urlObj.searchParams.set('range', `${offset}-${rangeEnd}`);
            return await this.fetchImpl(urlObj.toString(), {
              method: 'GET',
              cache: 'no-store',
              headers: stream.headers,
              signal,
            });
          }
          return await this.fetchImpl(stream.url, {
            method: 'GET',
            cache: 'no-store',
            headers: {
              ...(stream.headers ?? {}),
              Range: `bytes=${offset}-${rangeEnd}`,
            },
            signal,
          });
        };

        let res = await fetchChunk(useQueryRange);
        if (!res.ok && !useQueryRange && res.status === 403) {
          await res.body?.cancel().catch(() => {});
          useQueryRange = true;
          res = await fetchChunk(true);
        }

        if (!res.ok || !res.body) {
          throw new Error(
            `Upstream audio download failed at offset ${offset}: HTTP ${res.status}`,
          );
        }

        const contentRange = res.headers.get('content-range');
        if (contentRange) {
          const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
          if (match) {
            totalSize = Number(match[1]);
          }
        } else if (res.status === 200 && !useQueryRange) {
          const fullReadable = Readable.fromWeb(
            res.body as Parameters<typeof Readable.fromWeb>[0],
            { highWaterMark: STREAM_HIGH_WATER_MARK },
          );
          let fullBytes = 0;
          for await (const chunk of fullReadable) {
            const buf = chunk as Buffer;
            fullBytes += buf.length;
            if (!fileWriter.write(buf)) {
              await new Promise<void>((resolve, reject) => {
                const onDrain = () => {
                  fileWriter.off('error', onErr);
                  resolve();
                };
                const onErr = (err: Error) => {
                  fileWriter.off('drain', onDrain);
                  reject(err);
                };
                fileWriter.once('drain', onDrain);
                fileWriter.once('error', onErr);
              });
            }
          }
          await new Promise<void>((resolve, reject) => {
            fileWriter.once('error', reject);
            fileWriter.end(() => resolve());
          });
          return fullBytes;
        }

        const chunkReadable = Readable.fromWeb(
          res.body as Parameters<typeof Readable.fromWeb>[0],
          { highWaterMark: STREAM_HIGH_WATER_MARK },
        );

        let chunkBytes = 0;
        for await (const chunk of chunkReadable) {
          const buf = chunk as Buffer;
          chunkBytes += buf.length;
          if (!fileWriter.write(buf)) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => {
                fileWriter.off('error', onErr);
                resolve();
              };
              const onErr = (err: Error) => {
                fileWriter.off('drain', onDrain);
                reject(err);
              };
              fileWriter.once('drain', onDrain);
              fileWriter.once('error', onErr);
            });
          }
        }

        if (chunkBytes === 0) break;
        offset += chunkBytes;
        if (totalSize > 0 && offset >= totalSize) break;
        if (chunkBytes < UPSTREAM_RANGE_CHUNK_BYTES) break;
      }

      await new Promise<void>((resolve, reject) => {
        fileWriter.once('error', reject);
        fileWriter.end(() => resolve());
      });
      return offset;
    } catch (err) {
      fileWriter.destroy();
      throw err;
    }
  }

  private async enforceCacheLimit(protectedKey: string): Promise<void> {
    if (this.fileCache.size <= MAX_CACHED_FILES) return;

    // Never evict a file that a DLNA radio is still actively streaming over HTTP
    const sorted = Array.from(this.fileCache.values())
      .filter(
        (entry) => entry.cacheKey !== protectedKey && entry.activeStreams <= 0,
      )
      .sort((a, b) => a.lastUsedMs - b.lastUsedMs);

    while (this.fileCache.size > MAX_CACHED_FILES && sorted.length > 0) {
      const victim = sorted.shift()!;
      this.fileCache.delete(victim.cacheKey);
      this.tokenToFile.delete(victim.token);
      await fsp.rm(victim.filePath, { force: true }).catch(() => {});
    }
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const reqUrl = req.url ?? '/';
    this.logger?.debug(
      'http',
      `${req.method ?? 'GET'} ${reqUrl} from ${req.socket.remoteAddress ?? 'unknown'}`,
      { range: req.headers.range, ua: req.headers['user-agent'] },
    );
    const streamMatch = /^\/stream\/([a-f0-9]+)\.[a-z0-9]+$/i.exec(reqUrl);
    if (streamMatch) {
      const entry = this.tokenToFile.get(streamMatch[1]);
      if (!entry || !fs.existsSync(entry.filePath)) {
        res.writeHead(404);
        res.end();
        return;
      }
      this.serveDiskFile(req, res, entry);
      return;
    }

    const artMatch = /^\/art\/([a-f0-9]+)\.jpg$/i.exec(reqUrl);
    if (artMatch) {
      const artEntry = this.tokenToArt.get(artMatch[1]);
      if (!artEntry) {
        res.writeHead(404);
        res.end();
        return;
      }
      artEntry.lastUsedMs = Date.now();
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': artEntry.data.length,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
        'transferMode.dlna.org': 'Interactive',
        'contentFeatures.dlna.org': DLNA_FEATURES_JPEG,
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(artEntry.data);
      }
      return;
    }

    const proxyMatch = /^\/proxy\/([a-f0-9]+)\.[a-z0-9]+$/i.exec(reqUrl);
    if (proxyMatch) {
      const proxyEntry = this.proxyEntries.get(proxyMatch[1]);
      if (!proxyEntry) {
        res.writeHead(404);
        res.end();
        return;
      }
      await this.serveZeroCopyProxy(req, res, proxyEntry);
      return;
    }

    res.writeHead(404);
    res.end();
  }

  private serveDiskFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    entry: CachedFileEntry,
  ): void {
    entry.lastUsedMs = Date.now();
    const totalSize = entry.size;
    const baseHeaders: Record<string, string | number> = {
      'Content-Type': entry.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'transferMode.dlna.org': 'Streaming',
      'contentFeatures.dlna.org': entry.dlnaFeatures,
    };

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = totalSize - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/i.exec(rangeHeader);
      if (match) {
        start = match[1] ? Number(match[1]) : 0;
        end = match[2] ? Number(match[2]) : totalSize - 1;
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= totalSize ||
          end < start
        ) {
          res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
          res.end();
          return;
        }
        end = Math.min(end, totalSize - 1);
        statusCode = 206;
        baseHeaders['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
      }
    }

    baseHeaders['Content-Length'] = end - start + 1;
    res.writeHead(statusCode, baseHeaders);

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    entry.activeStreams++;
    let decremented = false;
    const releaseStream = () => {
      if (decremented) return;
      decremented = true;
      entry.activeStreams = Math.max(0, entry.activeStreams - 1);
    };

    const fileStream = fs.createReadStream(entry.filePath, {
      start,
      end,
      highWaterMark: STREAM_HIGH_WATER_MARK,
    });

    res.once('close', releaseStream);
    res.once('finish', releaseStream);

    req.on('close', () => {
      releaseStream();
      fileStream.destroy();
    });

    fileStream.on('error', () => {
      releaseStream();
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });

    fileStream.pipe(res);
  }

  private async serveZeroCopyProxy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    entry: ProxyStreamEntry,
  ): Promise<void> {
    const controller = new AbortController();
    req.on('close', () => controller.abort());

    const upstreamHeaders: Record<string, string> = {
      ...(entry.upstreamHeaders ?? {}),
    };
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }

    try {
      const upstream = await this.fetchImpl(entry.upstreamUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        cache: 'no-store',
        headers: upstreamHeaders,
        signal: controller.signal,
      });

      const responseHeaders: Record<string, string> = {
        'Content-Type': entry.mimeType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'transferMode.dlna.org': 'Streaming',
        'contentFeatures.dlna.org': entry.dlnaFeatures,
      };

      const contentLength = upstream.headers.get('content-length');
      if (contentLength) responseHeaders['Content-Length'] = contentLength;
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) responseHeaders['Content-Range'] = contentRange;

      res.writeHead(upstream.status, responseHeaders);

      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as Parameters<typeof Readable.fromWeb>[0],
        { highWaterMark: STREAM_HIGH_WATER_MARK },
      );

      req.on('close', () => {
        nodeStream.destroy();
      });

      nodeStream.on('error', () => {
        res.end();
      });

      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    }
  }
}
