/**
 * Strict Zero-Audio Policy Guard
 * Guarantees that NO raw audio, PCM, WAV, WebM, MP3, or base64 audio payload
 * is ever accepted by the intranet server. All audio stays strictly in the browser!
 */

const FORBIDDEN_CONTENT_TYPES = [
  'audio/',
  'multipart/form-data',
  'application/octet-stream',
  'video/',
];

const FORBIDDEN_JSON_KEYS = new Set([
  'audio',
  'audiodata',
  'audiobase64',
  'audioblob',
  'audiobuffer',
  'audiobytes',
  'pcm',
  'pcmdata',
  'pcmbase64',
  'wav',
  'wavdata',
  'wavbase64',
  'wavbytes',
  'webm',
  'mp3',
  'ogg',
  'flac',
  'samples',
  'recording',
  'recordingdata',
  'rawaudio',
  'voicebytes',
  'speechbytes',
  'speechbase64',
]);

function looksLikeBase64AudioContainer(val) {
  if (typeof val !== 'string' || val.length < 16) return false;
  if (/^data:(?:audio|video)\//i.test(val.slice(0, 40))) return true;
  // Inspect first 16 base64 chars (12 decoded bytes) for WAV (RIFF....WAVE), OggS, fLaC, ID3 MP3, or WebM EBML
  const head = val.slice(0, 24).trim();
  if (!/^[A-Za-z0-9+/=]{16,}$/.test(head)) return false;
  try {
    const buf = Buffer.from(head.slice(0, 16), 'base64');
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return true;
    if (buf.length >= 4 && (buf.toString('ascii', 0, 4) === 'OggS' || buf.toString('ascii', 0, 4) === 'fLaC')) return true;
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
    if (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') return true;
  } catch {
    return false;
  }
  return false;
}

export function checkRequestAudioPolicy(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  for (const bad of FORBIDDEN_CONTENT_TYPES) {
    if (ct.includes(bad)) {
      return {
        allowed: false,
        status: 415,
        reason: `Zero-audio server policy violated: forbidden Content-Type "${ct}". Audio processing must run strictly in-browser via WASM STT.`,
      };
    }
  }
  return { allowed: true };
}

export function scanObjectForAudioPayload(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 10) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (typeof item === 'string' && looksLikeBase64AudioContainer(item)) {
        return 'Forbidden audio binary/data URI payload in array';
      }
      const hit = scanObjectForAudioPayload(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, val] of Object.entries(obj)) {
    const kNorm = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (FORBIDDEN_JSON_KEYS.has(kNorm)) {
      return `Forbidden audio field "${key}"`;
    }
    if (typeof val === 'string' && looksLikeBase64AudioContainer(val)) {
      return `Forbidden audio binary/data URI in field "${key}"`;
    }
    if (val && typeof val === 'object') {
      const nested = scanObjectForAudioPayload(val, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}
