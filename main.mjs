// Whitespace Squeezer: fastest Node 22 normalizer.
//
// Reads the single .in file in MAKEFUN_INPUT_DIR (fallback /input) and writes
// the matching .out file in MAKEFUN_OUTPUT_DIR (fallback /output).
//
// Normalization, byte for byte: a blank is a space (0x20) or a tab (0x09) and
// nothing else; a line ends at LF (0x0A) and nowhere else. Every longest run
// of blanks inside a line becomes one space; a run at the start or end of a
// line is removed, so a line of blanks alone becomes empty. LFs are kept
// exactly as they are, including a trailing one only when the input has it,
// and an empty input gives an empty output. Every other byte (BOM, VT, FF,
// Unicode spaces, U+0085, U+2028/2029, multibyte UTF-8) passes through
// unchanged, which is why the work is done on raw bytes, never on decoded
// text: no byte of a multibyte character can be 0x09, 0x0A or 0x20.
//
// Output is never longer than input, so each engine compacts the input
// buffer in place and the answer is its first o bytes.
//
// Three engines, chosen by sampling the file (see chooseEngine):
//  - squeezeWords: scans four bytes at a time with SWAR masks that flag a
//    word holding a tab, two blanks in a row, or a blank beside an LF.
//    Unflagged words are already correct output and accumulate into a clean
//    span that is shifted left in one native copy only when a flagged word
//    forces a flush; a flagged word is settled byte by byte. Fastest when
//    most of the file is already in order (clean text, other scripts, long
//    lines, code).
//  - squeezeSpans: skips each blank run, then copies each content span byte
//    by byte. Fastest when blank runs are long and frequent (tables,
//    tab-separated fields, blank lines, mixtures).
//  - squeezeBytes: one state machine over every byte. Fastest when content
//    runs are one or two bytes (short words), where span bookkeeping costs
//    more than it saves.
//
// State shared by the byte engines: mode 0 = at line start (blanks dropped),
// 1 = in content (a blank becomes pending), 2 = a blank run after content is
// pending: it turns into one space only if content follows on the same line,
// and is dropped before an LF or at end of file.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

function squeezeBytes(buf) {
  const n = buf.length;
  let o = 0;
  let mode = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 32 || b === 9) {
      if (mode === 1) mode = 2;
    } else if (b === 10) {
      buf[o++] = 10;
      mode = 0;
    } else {
      if (mode === 2) buf[o++] = 32;
      buf[o++] = b;
      mode = 1;
    }
  }
  return o;
}

function squeezeSpans(buf) {
  const n = buf.length;
  let o = 0;
  let i = 0;
  let mode = 0;
  while (i < n) {
    let b = buf[i];
    if (b === 32 || b === 9) {
      if (mode === 1) mode = 2;
      i++;
      while (i < n && ((b = buf[i]) === 32 || b === 9)) i++;
      if (i >= n) break; // trailing run: pending space is dropped
      b = buf[i];
    }
    if (b === 10) {
      buf[o++] = 10;
      mode = 0;
      i++;
      continue;
    }
    if (mode === 2) buf[o++] = 32;
    mode = 1;
    // Copy the content span up to the next blank or LF.
    do {
      buf[o++] = b;
      i++;
    } while (i < n && (b = buf[i]) !== 32 && b !== 9 && b !== 10);
  }
  return o;
}

// SWAR has-byte mask: 0x80 in each byte lane equal to the broadcast byte.
// For word x and broadcast c: y = x ^ c; (y - 0x01010101) & ~y & 0x80808080.
function squeezeWords(buf) {
  const n = buf.length;
  const words = new Uint32Array(buf.buffer, buf.byteOffset, n >> 2);
  const nw = words.length;
  let o = 0; // output bytes flushed so far
  let spanStart = 0; // start of the clean span not yet shifted to o
  // What the byte just before the current word is:
  // 0 = line start (LF or file start), 1 = content,
  // 2 = pending blank run, its space not yet written (owed),
  // 3 = a single space that is the last byte of the clean span; it stays
  //     only if content follows, so a blank or LF next removes it again.
  let prev = 0;
  let owed = false;
  for (let w = 0; w < nw; w++) {
    const x = words[w];
    let y = x ^ 0x20202020;
    const sp = (y - 0x01010101) & ~y & 0x80808080;
    y = x ^ 0x09090909;
    const tb = (y - 0x01010101) & ~y & 0x80808080;
    y = x ^ 0x0a0a0a0a;
    const lf = (y - 0x01010101) & ~y & 0x80808080;
    const bl = sp | tb;
    // Flagged: any tab, two blanks in a row, or a blank beside an LF.
    // (Masks hold 0x80 per matching byte, so >>> 8 lines a byte up with
    // its left neighbour.)
    let bad = tb | (bl & (bl >>> 8)) | (bl & (lf >>> 8)) | (lf & (bl >>> 8));
    const first = x & 0xff;
    if (prev !== 1 && (first === 32 || first === 9)) bad = 1;
    if ((prev === 2 || prev === 3) && first === 10) bad = 1;
    if (!bad) {
      const last = x >>> 24;
      prev = last === 10 ? 0 : last === 32 ? 3 : 1;
      continue;
    }
    // Flush the clean span up to this word, then settle its four bytes
    // with the byte state machine. Writes stay at or behind the read
    // position, so unread input is never overwritten.
    const s = w << 2;
    let end = s;
    let mode;
    if (prev === 3 && (first === 32 || first === 9 || first === 10)) {
      end = s - 1; // the span's trailing space joins this run: drop it
      mode = 2;
    } else {
      mode = prev === 0 ? 0 : prev === 2 ? 2 : 1;
    }
    if (owed && end > spanStart) buf[o++] = 32;
    owed = false;
    if (end > spanStart) {
      if (o !== spanStart) buf.copyWithin(o, spanStart, end);
      o += end - spanStart;
    }
    for (let i = s; i < s + 4; i++) {
      const b = buf[i];
      if (b === 32 || b === 9) {
        if (mode === 1) mode = 2;
      } else if (b === 10) {
        buf[o++] = 10;
        mode = 0;
      } else {
        if (mode === 2) buf[o++] = 32;
        buf[o++] = b;
        mode = 1;
      }
    }
    spanStart = s + 4;
    prev = mode;
    owed = mode === 2;
  }
  // Tail of fewer than four bytes, with the same flush rules.
  const s = nw << 2;
  let end = s;
  let mode;
  if (prev === 3 && (s >= n || buf[s] === 32 || buf[s] === 9 || buf[s] === 10)) {
    end = s - 1;
    mode = 2;
  } else {
    mode = prev === 0 ? 0 : prev === 2 ? 2 : 1;
  }
  if (owed && end > spanStart) buf[o++] = 32;
  if (end > spanStart) {
    if (o !== spanStart) buf.copyWithin(o, spanStart, end);
    o += end - spanStart;
  }
  for (let i = s; i < n; i++) {
    const b = buf[i];
    if (b === 32 || b === 9) {
      if (mode === 1) mode = 2;
    } else if (b === 10) {
      buf[o++] = 10;
      mode = 0;
    } else {
      if (mode === 2) buf[o++] = 32;
      buf[o++] = b;
      mode = 1;
    }
  }
  return o;
}

// Pick an engine from samples spread through the file: first the share of
// words squeezeWords would flag, and only for a dense file the average
// content-run length. Sampling reads at most 4 KiB, so it pays only on
// files of 1 MiB and up; smaller files and unaligned buffers take the
// byte engine.
function chooseEngine(buf) {
  const n = buf.length;
  if (n < 1048576 || buf.byteOffset % 4 !== 0) return squeezeBytes;
  const words = new Uint32Array(buf.buffer, buf.byteOffset, n >> 2);
  const regions = 4;
  const regionWords = 256;
  let bad = 0;
  let sampled = 0;
  for (let r = 0; r < regions; r++) {
    const startWord = Math.floor((words.length - regionWords) * r / (regions - 1));
    let prev = 1;
    for (let w = startWord; w < startWord + regionWords; w++) {
      const x = words[w];
      let y = x ^ 0x20202020;
      const sp = (y - 0x01010101) & ~y & 0x80808080;
      y = x ^ 0x09090909;
      const tb = (y - 0x01010101) & ~y & 0x80808080;
      y = x ^ 0x0a0a0a0a;
      const lf = (y - 0x01010101) & ~y & 0x80808080;
      const bl = sp | tb;
      let flagged = tb | (bl & (bl >>> 8)) | (bl & (lf >>> 8)) | (lf & (bl >>> 8));
      const first = x & 0xff;
      if (prev !== 1 && (first === 32 || first === 9)) flagged = 1;
      if ((prev === 2 || prev === 3) && first === 10) flagged = 1;
      sampled++;
      if (flagged) {
        bad++;
        let mode = prev === 0 ? 0 : prev === 2 ? 2 : 1;
        if (prev === 3 && (first === 32 || first === 9 || first === 10)) mode = 2;
        for (let i = w << 2; i < (w << 2) + 4; i++) {
          const b = buf[i];
          if (b === 32 || b === 9) {
            if (mode === 1) mode = 2;
          } else if (b === 10) {
            mode = 0;
          } else {
            mode = 1;
          }
        }
        prev = mode;
      } else {
        const last = x >>> 24;
        prev = last === 10 ? 0 : last === 32 ? 3 : 1;
      }
    }
  }
  if (bad * 5 < sampled) return squeezeWords; // under 20% flagged
  // Dense file: short content runs favour the byte engine, longer ones
  // the span engine.
  let contentBytes = 0;
  let contentRuns = 0;
  for (let r = 0; r < regions; r++) {
    const startWord = Math.floor((words.length - regionWords) * r / (regions - 1));
    let inRun = false;
    const from = startWord << 2;
    const to = from + regionWords * 4;
    for (let i = from; i < to; i++) {
      const b = buf[i];
      if (b === 32 || b === 9 || b === 10) {
        inRun = false;
      } else {
        contentBytes++;
        if (!inRun) {
          contentRuns++;
          inRun = true;
        }
      }
    }
  }
  if (contentRuns > 0 && contentBytes < contentRuns * 3) return squeezeBytes;
  return squeezeSpans;
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const name = readdirSync(inputDir).find((entry) => entry.endsWith('.in'));
const buf = readFileSync(inputDir + '/' + name);
const outLength = chooseEngine(buf)(buf);
writeFileSync(outputDir + '/' + name.slice(0, -3) + '.out', buf.subarray(0, outLength));
