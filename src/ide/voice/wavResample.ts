import * as fs from "fs";
import { log } from "../../log";

/**
 * Convert a PCM WAV to 16 kHz mono 16-bit — much more reliable for Windows SAPI.
 * (Device-default MCI WAVs are often 44.1k stereo; SAPI then produces gibberish.)
 */
export function convertWavToSapiFriendly(
  inputPath: string,
  outputPath: string
): string {
  const buf = fs.readFileSync(inputPath);
  if (buf.length < 44) {
    throw new Error("WAV too small to convert");
  }
  if (
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    // Leave as-is; SAPI will try
    fs.copyFileSync(inputPath, outputPath);
    return outputPath;
  }

  let offset = 12;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && size >= 16) {
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === "data") {
      dataOffset = body;
      dataSize = Math.min(size, buf.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }

  if (dataOffset < 0 || audioFormat !== 1 || (bitsPerSample !== 16 && bitsPerSample !== 8)) {
    log("wavResample: unsupported format, using original", {
      audioFormat,
      bitsPerSample,
      sampleRate,
      channels,
    });
    fs.copyFileSync(inputPath, outputPath);
    return outputPath;
  }

  // Decode to float mono
  const samples: number[] = [];
  if (bitsPerSample === 16) {
    const frame = channels * 2;
    for (let i = dataOffset; i + frame <= dataOffset + dataSize; i += frame) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        sum += buf.readInt16LE(i + c * 2) / 32768;
      }
      samples.push(sum / channels);
    }
  } else {
    const frame = channels;
    for (let i = dataOffset; i + frame <= dataOffset + dataSize; i += frame) {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        sum += (buf[i + c] - 128) / 128;
      }
      samples.push(sum / channels);
    }
  }

  const targetRate = 16000;
  const outSamples =
    sampleRate === targetRate
      ? samples
      : resampleLinear(samples, sampleRate, targetRate);

  // Build WAV
  const dataBytes = Buffer.alloc(outSamples.length * 2);
  for (let i = 0; i < outSamples.length; i++) {
    const v = Math.max(-1, Math.min(1, outSamples[i]));
    dataBytes.writeInt16LE((v * 32767) | 0, i * 2);
  }

  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(targetRate, 24);
  header.writeUInt32LE(targetRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits
  header.write("data", 36);
  header.writeUInt32LE(dataBytes.length, 40);

  fs.writeFileSync(outputPath, Buffer.concat([header, dataBytes]));
  log(
    "wavResample:",
    `${sampleRate}Hz ${channels}ch → 16k mono`,
    outSamples.length,
    "samples"
  );
  return outputPath;
}

function resampleLinear(
  input: number[],
  fromRate: number,
  toRate: number
): number[] {
  if (input.length === 0) return [];
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Array<number>(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const t = src - i0;
    out[i] = input[i0] * (1 - t) + input[i1] * t;
  }
  return out;
}
