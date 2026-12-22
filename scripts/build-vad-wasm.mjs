#!/usr/bin/env node
/**
 * Builds a genuine verified WebAssembly binary (extension/src/wasm/vad_dsp.wasm)
 * exporting two pure-WASM DSP routines operating on linear memory f32 PCM audio:
 *   1. compute_rms(ptr: i32, len: i32) -> f32
 *      Computes DC-offset-corrected Root Mean Square amplitude of a 16kHz Float32 PCM frame.
 *   2. detect_speech(ptr: i32, len: i32, threshold: f32) -> i32
 *      Returns 1 if speech energy >= threshold (VAD active), 0 otherwise.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'extension', 'src', 'wasm', 'vad_dsp.wasm');

function uleb128(val) {
  const bytes = [];
  do {
    let b = val & 0x7f;
    val >>>= 7;
    if (val !== 0) b |= 0x80;
    bytes.push(b);
  } while (val !== 0);
  return bytes;
}

function section(id, content) {
  return [id, ...uleb128(content.length), ...content];
}

function strBytes(s) {
  const b = [...Buffer.from(s, 'utf8')];
  return [...uleb128(b.length), ...b];
}

function buildVadWasm() {
  // Types:
  // 0: (i32, i32) -> f32         (compute_rms)
  // 1: (i32, i32, f32) -> i32    (detect_speech)
  const typeSection = section(0x01, [
    0x02,
    0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7d,
    0x60, 0x03, 0x7f, 0x7f, 0x7d, 0x01, 0x7f,
  ]);

  // Function section: fn 0 -> type 0, fn 1 -> type 1
  const funcSection = section(0x03, [0x02, 0x00, 0x01]);

  // Memory section: 1 memory, initial 4 pages (256KB), max 64 pages (4MB)
  const memSection = section(0x05, [0x01, 0x01, 0x04, 0x40]);

  // Export section: memory, compute_rms, detect_speech
  const exportSection = section(0x07, [
    0x03,
    ...strBytes('memory'), 0x02, 0x00,
    ...strBytes('compute_rms'), 0x00, 0x00,
    ...strBytes('detect_speech'), 0x00, 0x01,
  ]);

  // Function 0: compute_rms(ptr: i32, len: i32) -> f32
  // Locals: 2: i (i32), 3: sum (f32), 4: mean (f32), 5: sq (f32), 6: diff (f32)
  const fn0Body = [
    0x02, // 2 local declarations
    0x01, 0x7f, // 1 x i32 (local 2 = i)
    0x04, 0x7d, // 4 x f32 (locals 3..6 = sum, mean, sq, diff)

    // if (len <= 0) return 0.0
    0x20, 0x01, // local.get 1 (len)
    0x41, 0x00, // i32.const 0
    0x4c,       // i32.le_s
    0x04, 0x40, // if
    0x43, 0x00, 0x00, 0x00, 0x00, // f32.const 0.0
    0x0f,       // return
    0x0b,       // end

    // Pass 1: compute mean for DC offset removal
    0x02, 0x40, // block
      0x03, 0x40, // loop
        0x20, 0x02, // i
        0x20, 0x01, // len
        0x4e,       // i32.ge_s
        0x0d, 0x01, // br_if 1 (break block)

        // sum += f32.load(ptr + i*4)
        0x20, 0x03, // sum
        0x20, 0x00, // ptr
        0x20, 0x02, // i
        0x41, 0x02, // 2
        0x74,       // i32.shl
        0x6a,       // i32.add
        0x2a, 0x02, 0x00, // f32.load align=2 offset=0
        0x92,       // f32.add
        0x21, 0x03, // local.set 3 (sum)

        // i++
        0x20, 0x02,
        0x41, 0x01,
        0x6a,
        0x21, 0x02,
        0x0c, 0x00, // br 0 (loop)
      0x0b,
    0x0b,

    // mean = sum / f32(len)
    0x20, 0x03,
    0x20, 0x01,
    0xb2,       // f32.convert_i32_s
    0x95,       // f32.div
    0x21, 0x04, // local.set 4 (mean)

    // Pass 2: sum of squares of (sample - mean)
    0x41, 0x00,
    0x21, 0x02, // i = 0
    0x02, 0x40,
      0x03, 0x40,
        0x20, 0x02,
        0x20, 0x01,
        0x4e,
        0x0d, 0x01,

        // diff = sample - mean
        0x20, 0x00,
        0x20, 0x02,
        0x41, 0x02,
        0x74,
        0x6a,
        0x2a, 0x02, 0x00,
        0x20, 0x04,
        0x93,       // f32.sub
        0x22, 0x06, // local.tee 6 (diff)
        0x20, 0x06,
        0x94,       // f32.mul
        0x20, 0x05, // sq
        0x92,       // f32.add
        0x21, 0x05, // local.set 5 (sq)

        // i++
        0x20, 0x02,
        0x41, 0x01,
        0x6a,
        0x21, 0x02,
        0x0c, 0x00,
      0x0b,
    0x0b,

    // return sqrt(sq / f32(len))
    0x20, 0x05,
    0x20, 0x01,
    0xb2,
    0x95,
    0x91,       // f32.sqrt
    0x0b,       // end fn0
  ];

  // Function 1: detect_speech(ptr: i32, len: i32, threshold: f32) -> i32
  const fn1Body = [
    0x00, // 0 locals
    0x20, 0x00, // ptr
    0x20, 0x01, // len
    0x10, 0x00, // call compute_rms
    0x20, 0x02, // threshold
    0x60,       // f32.ge
    0x0b,       // end fn1
  ];

  const codeContent = [
    0x02,
    ...uleb128(fn0Body.length), ...fn0Body,
    ...uleb128(fn1Body.length), ...fn1Body,
  ];
  const codeSection = section(0x0a, codeContent);

  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSection,
    ...funcSection,
    ...memSection,
    ...exportSection,
    ...codeSection,
  ]);
}

async function main() {
  const bytes = buildVadWasm();
  // Verify the binary compiles and produces exact mathematical results in V8 WebAssembly
  const { instance } = await WebAssembly.instantiate(bytes);
  const { memory, compute_rms, detect_speech } = instance.exports;
  const f32 = new Float32Array(memory.buffer, 0, 160);
  // Test silence + DC offset (0.25 constant -> DC-removed RMS must be ~0)
  f32.fill(0.25);
  const rmsSilence = compute_rms(0, 160);
  if (rmsSilence > 1e-5) throw new Error(`Expected DC-removed RMS ~0, got ${rmsSilence}`);
  if (detect_speech(0, 160, 0.015) !== 0) throw new Error('Expected silence VAD=0');

  // Test sine wave amplitude 0.5 -> RMS ~ 0.5 / sqrt(2) = 0.35355
  for (let i = 0; i < 160; i++) f32[i] = 0.5 * Math.sin((2 * Math.PI * i) / 16);
  const rmsSine = compute_rms(0, 160);
  if (Math.abs(rmsSine - 0.35355) > 0.005) throw new Error(`Expected RMS ~0.35355, got ${rmsSine}`);
  if (detect_speech(0, 160, 0.015) !== 1) throw new Error('Expected speech VAD=1');

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, bytes);
  console.log(`Built & verified ${OUT_FILE} (${bytes.length} bytes, silenceRMS=${rmsSilence.toFixed(6)}, sineRMS=${rmsSine.toFixed(5)})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
