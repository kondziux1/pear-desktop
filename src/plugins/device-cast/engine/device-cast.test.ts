import http from 'node:http';

import { expect, test } from '@playwright/test';

import { buildDidlLiteMetadata, DlnaFsapiAdapter } from './adapters/dlna-fsapi';
import {
  escapeXml,
  extractXmlTag,
  formatDlnaTime,
  parseDlnaTime,
  resolveRelativeUrl,
  unescapeXml,
} from './network';
import {
  parseCodecFamily,
  parseContainer,
  parseUrlExpiry,
} from './stream-resolver';

import type { CastDevice, CastTrack, PreparedMedia } from './types';

test('XML helpers and DLNA time formatting round-trip cleanly', () => {
  const sample = 'Rock & Roll <"Live"> \'2026\'';
  const escaped = escapeXml(sample);
  expect(escaped).toBe(
    'Rock &amp; Roll &lt;&quot;Live&quot;&gt; &apos;2026&apos;',
  );
  expect(unescapeXml(escaped)).toBe(sample);
  expect(extractXmlTag(`<dc:title>${escaped}</dc:title>`, 'title')).toBe(
    sample,
  );

  expect(formatDlnaTime(0)).toBe('00:00:00');
  expect(formatDlnaTime(3665)).toBe('01:01:05');
  expect(parseDlnaTime('01:01:05')).toBe(3665);
  expect(parseDlnaTime('NOT_IMPLEMENTED')).toBe(0);
  expect(
    resolveRelativeUrl('http://192.168.1.50:8080/dd.xml', '/AVTransport'),
  ).toBe('http://192.168.1.50:8080/AVTransport');
});

test('buildDidlLiteMetadata emits valid UPnP item with single audio <res> and LAN album art', () => {
  const track: CastTrack = {
    videoId: 'vid123',
    title: 'Song & Title',
    artist: 'Artist <One>',
    durationSec: 195,
    trackNumber: 2,
  };
  const media: PreparedMedia = {
    url: 'http://192.168.1.10:5000/stream/abc.mp3',
    mimeType: 'audio/mpeg',
    tier: 2,
    contentLength: 4096,
    formatExt: 'mp3',
    dlnaFeatures: 'DLNA.ORG_PN=MP3',
    albumArtUrl: 'http://192.168.1.10:5000/art/def.jpg',
  };

  const didl = buildDidlLiteMetadata(track, media);
  expect(didl).toContain('<dc:title>Song &amp; Title</dc:title>');
  expect(didl).toContain('<upnp:artist>Artist &lt;One&gt;</upnp:artist>');
  expect(didl).toContain('<upnp:album>Pear Desktop</upnp:album>');
  expect(didl).toContain(
    '<upnp:originalTrackNumber>2</upnp:originalTrackNumber>',
  );
  expect(didl).toContain(
    '<upnp:albumArtURI>http://192.168.1.10:5000/art/def.jpg</upnp:albumArtURI>',
  );
  expect(didl).toContain('duration="00:03:15" size="4096"');
  expect(didl.match(/<res /g)?.length).toBe(1);
});

test('stream-resolver MIME and expiry parsers classify formats accurately', () => {
  expect(parseCodecFamily('audio/mp4; codecs="mp4a.40.2"')).toBe('aac');
  expect(parseCodecFamily('audio/webm; codecs="opus"')).toBe('opus');
  expect(parseContainer('audio/mp4')).toBe('m4a');
  expect(parseContainer('video/mp4')).toBe('mp4');
  expect(parseContainer('audio/webm')).toBe('webm');
  expect(parseUrlExpiry('https://example.com/v?expire=1800000000')).toBe(
    1_800_000_000_000,
  );
});

test('DlnaFsapiAdapter uses FSAPI for volume and sequential SOAP for status', async () => {
  let soapCalls = 0;
  let fsapiVolumeSet: string | null = null;

  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      if (url.startsWith('/fsapi/CREATE_SESSION')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          '<fsapiResponse><status>FS_OK</status><sessionId>999</sessionId></fsapiResponse>',
        );
      } else if (url.startsWith('/fsapi/GET/netRemote.sys.caps.volumeSteps')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          '<fsapiResponse><status>FS_OK</status><value><u8>32</u8></value></fsapiResponse>',
        );
      } else if (url.startsWith('/fsapi/SET/netRemote.sys.audio.volume')) {
        fsapiVolumeSet = new URL(`http://x${url}`).searchParams.get('value');
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end('<fsapiResponse><status>FS_OK</status></fsapiResponse>');
      } else if (url.startsWith('/fsapi/GET/netRemote.sys.audio.volume')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          '<fsapiResponse><status>FS_OK</status><value><u8>16</u8></value></fsapiResponse>',
        );
      } else if (url.startsWith('/fsapi/GET/netRemote.sys.audio.mute')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          '<fsapiResponse><status>FS_OK</status><value><u8>0</u8></value></fsapiResponse>',
        );
      } else if (url === '/AVTransport/control') {
        soapCalls++;
        const action = String(req.headers.soapaction ?? '');
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        if (action.includes('GetTransportInfo')) {
          res.end(
            '<s:Envelope><s:Body><u:GetTransportInfoResponse><CurrentTransportState>PLAYING</CurrentTransportState></u:GetTransportInfoResponse></s:Body></s:Envelope>',
          );
        } else if (action.includes('GetPositionInfo')) {
          res.end(
            '<s:Envelope><s:Body><u:GetPositionInfoResponse><RelTime>00:00:12</RelTime><TrackDuration>00:03:15</TrackDuration></u:GetPositionInfoResponse></s:Body></s:Envelope>',
          );
        } else {
          res.end('<s:Envelope><s:Body><ok/></s:Body></s:Envelope>');
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = mockServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const adapter = new DlnaFsapiAdapter();
    const device: CastDevice = {
      id: 'dlna:mock',
      name: 'Mock Radio',
      protocol: 'dlna',
      host: '127.0.0.1',
      port,
      online: true,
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
      dlna: {
        location: `http://127.0.0.1:${port}/dd.xml`,
        avTransportUrl: `http://127.0.0.1:${port}/AVTransport/control`,
      },
      fsapi: {
        baseUrl: `http://127.0.0.1:${port}/fsapi`,
        pin: '1234',
      },
    };

    await adapter.setVolume(device, 50);
    expect(fsapiVolumeSet).toBe('16');

    const status = await adapter.getStatus(device);
    expect(status.state).toBe('PLAYING');
    expect(status.positionSec).toBe(12);
    expect(status.durationSec).toBe(195);
    expect(status.volume).toBe(52);
    expect(status.muted).toBe(false);
    expect(soapCalls).toBe(2);
  } finally {
    await new Promise<void>((resolve) => {
      mockServer.close(() => resolve());
    });
  }
});
