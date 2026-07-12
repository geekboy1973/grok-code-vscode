import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { log } from "../../log";

export type WavCaptureStats = {
  path: string;
  bytes: number;
  /** Duration in seconds (PCM only; 0 if unknown). */
  durationSec: number;
  /** Peak amplitude 0–1 for 16-bit PCM. */
  peak: number;
  /** RMS level 0–1. */
  rms: number;
  /** True if almost no energy (likely wrong device / muted). */
  silent: boolean;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  summary: string;
};

const LAST_WAV = path.join(os.tmpdir(), "grok-voice-last.wav");

/** Copy for diagnostics (overwritten each capture). */
export function saveLastCapture(wavPath: string): string {
  try {
    fs.copyFileSync(wavPath, LAST_WAV);
    return LAST_WAV;
  } catch (e) {
    log("saveLastCapture failed", e);
    return wavPath;
  }
}

export function getLastCapturePath(): string {
  return LAST_WAV;
}

/**
 * Analyze a standard PCM WAV (what MCI typically writes).
 */
export function analyzeWav(wavPath: string): WavCaptureStats {
  const buf = fs.readFileSync(wavPath);
  const bytes = buf.length;

  const empty: WavCaptureStats = {
    path: wavPath,
    bytes,
    durationSec: 0,
    peak: 0,
    rms: 0,
    silent: true,
    channels: 0,
    sampleRate: 0,
    bitsPerSample: 0,
    summary: `${bytes} bytes (unreadable or empty)`,
  };

  if (bytes < 44) return empty;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return { ...empty, summary: `${bytes} bytes (not a WAV RIFF file)` };
  }

  // Walk chunks for fmt + data
  let offset = 12;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && size >= 16) {
      // audioFormat = buf.readUInt16LE(body) // 1 = PCM
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === "data") {
      dataOffset = body;
      dataSize = size;
      break;
    }
    offset = body + size + (size % 2); // word align
  }

  if (dataOffset < 0 || dataSize <= 0) {
    return {
      ...empty,
      channels,
      sampleRate,
      bitsPerSample,
      summary: `${bytes} B, no PCM data chunk`,
    };
  }

  const end = Math.min(buf.length, dataOffset + dataSize);
  let peak = 0;
  let sumSq = 0;
  let n = 0;

  if (bitsPerSample === 16) {
    for (let i = dataOffset; i + 1 < end; i += 2) {
      const s = buf.readInt16LE(i);
      const a = Math.abs(s) / 32768;
      if (a > peak) peak = a;
      sumSq += a * a;
      n++;
    }
  } else if (bitsPerSample === 8) {
    for (let i = dataOffset; i < end; i++) {
      const a = Math.abs(buf[i] - 128) / 128;
      if (a > peak) peak = a;
      sumSq += a * a;
      n++;
    }
  } else {
    // Unknown format — treat as non-silent if data is large enough
    const durationSec =
      sampleRate > 0 && channels > 0 && bitsPerSample > 0
        ? dataSize / (sampleRate * channels * (bitsPerSample / 8))
        : 0;
    return {
      path: wavPath,
      bytes,
      durationSec,
      peak: 0,
      rms: 0,
      silent: durationSec < 0.15,
      channels,
      sampleRate,
      bitsPerSample,
      summary: `${durationSec.toFixed(1)}s · ${Math.round(bytes / 1024)} KB · ${bitsPerSample}-bit (peak n/a)`,
    };
  }

  const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
  const durationSec =
    sampleRate > 0 && channels > 0
      ? dataSize / (sampleRate * channels * (bitsPerSample / 8))
      : 0;

  // Thresholds: peak under ~1.5% and low RMS ≈ silence / wrong device
  const silent = peak < 0.015 && rms < 0.005;

  const peakPct = Math.round(peak * 100);
  const summary = silent
    ? `${durationSec.toFixed(1)}s · ${Math.round(bytes / 1024)} KB · peak ${peakPct}% ⚠ SILENT/near-silent`
    : `${durationSec.toFixed(1)}s · ${Math.round(bytes / 1024)} KB · peak ${peakPct}%`;

  log("WAV analyze", summary, { channels, sampleRate, bitsPerSample, rms });

  return {
    path: wavPath,
    bytes,
    durationSec,
    peak,
    rms,
    silent,
    channels,
    sampleRate,
    bitsPerSample,
    summary,
  };
}
