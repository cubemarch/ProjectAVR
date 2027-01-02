import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectVideoFrame, load } from './detect.js';

export const MODEL_HASH = 'c15d8273adad2d0a92f014cc69ab2d6c311a06777a55545f2c4eb46f51911f0f';
// Limit work on small origins. Inference still covers every displayed frame.
export const FPS = [4, 6, 8, 10, 12].includes(Number(process.env.AVR_PREVIEW_FPS))
    ? Number(process.env.AVR_PREVIEW_FPS) : 12;
export const SEGMENT_SECONDS = 3;
const SIDE = 320;
const STRIDE = SIDE * SIDE * 3;
const CONTEXT = Math.ceil(FPS / 6);
const run = promisify(execFile);
let loading;

async function initialise() {
    const model = process.env.CENSOR_MODEL || fileURLToPath(new URL('../model/320n.onnx', import.meta.url));
    const digest = createHash('sha256').update(await readFile(model)).digest('hex');
    if (digest !== MODEL_HASH) {
        throw Error('Unexpected censor weights');
    }
    await load(model);
}

function cut(a, b) {
    let delta = 0;
    for (let i = 0; i < STRIDE; i += 96) delta += Math.abs(a[i] - b[i]);
    return delta > 48 * STRIDE / 96;
}

// Mosaic the padded detection itself, never the entire frame or unrelated labels.
function mosaic(rgb, { x, y, w, h }) {
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) throw Error('Invalid detection');
    const left = Math.max(0, Math.floor(x - w * 0.15 - 2));
    const top = Math.max(0, Math.floor(y - h * 0.15 - 2));
    const right = Math.min(SIDE, Math.ceil(x + w * 1.15 + 2));
    const bottom = Math.min(SIDE, Math.ceil(y + h * 1.15 + 2));
    if (right <= left || bottom <= top) throw Error('Off-screen detection');
    const block = Math.max(12, Math.ceil(Math.max(w, h) / 5));
    for (let j = top; j < bottom; j += block) {
        for (let i = left; i < right; i += block) {
            const end = Math.min(right, i + block);
            const last = Math.min(bottom, j + block);
            let r = 0, g = 0, b = 0;
            for (let row = j; row < last; row++) {
                for (let col = i; col < end; col++) {
                    const p = (row * SIDE + col) * 3;
                    r += rgb[p]; g += rgb[p + 1]; b += rgb[p + 2];
                }
            }
            const count = (end - i) * (last - j);
            const color = Buffer.from([r / count, g / count, b / count]);
            for (let row = j; row < last; row++) rgb.fill(color, (row * SIDE + i) * 3, (row * SIDE + end) * 3);
        }
    }
}

export async function redactFrames(raw, start, count, detect = detectVideoFrame) {
    if (raw.length % STRIDE || start < 0 || raw.length < (start + count) * STRIDE) throw Error('Truncated video');
    const frames = [];
    let shot = 0;
    for (let i = 0; i < raw.length; i += STRIDE) {
        const rgb = raw.subarray(i, i + STRIDE);
        if (i && cut(frames.at(-1).rgb, rgb)) shot++;
        const { boxes, whole } = await detect(rgb);
        if (whole || !Array.isArray(boxes)) throw Error('Uncertain video detection');
        frames.push({ rgb, boxes, shot });
    }
    // Include both sides of each timestamp, even on a freshly sought segment.
    // Hold a short-lived mask across detector dropouts, but never across a cut.
    const output = Buffer.alloc(count * STRIDE);
    for (let i = start; i < start + count; i++) {
        const offset = (i - start) * STRIDE;
        const frame = output.subarray(offset, offset + STRIDE);
        frames[i].rgb.copy(frame);
        for (const neighbour of frames.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1)) {
            if (neighbour.shot !== frames[i].shot) continue;
            for (const box of neighbour.boxes) {
                if (['FEMALE_GENITALIA_EXPOSED', 'MALE_GENITALIA_EXPOSED'].includes(box.label)) mosaic(frame, box);
            }
        }
    }
    return output;
}

export function timeline(duration) {
    const total = Math.ceil(duration * FPS);
    const size = SEGMENT_SECONDS * FPS;
    return Array.from({ length: Math.ceil(total / size) }, (_, i) => ({
        start: i * size, count: Math.min(size, total - i * size), total
    }));
}

async function ffmpeg(args, input) {
    // Never log the command line, source signatures or FFmpeg diagnostics.
    const task = run('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '1', '-filter_threads', '1', ...args],
        { encoding: 'buffer', timeout: 45000, maxBuffer: 16 * 1024 * 1024 });
    task.child.stdin.on('error', () => {});
    task.child.stdin.end(input);
    return (await task).stdout;
}

export async function renderSegment(source, { start, count, total }) {
    await (loading ??= initialise().catch(err => { loading = undefined; throw err; }));
    const lead = Math.min(start, CONTEXT);
    const n = Math.min(total - start, count + CONTEXT) + lead;
    // All catalog sources are side-by-side. Only one eye is emitted, so a
    // guest never receives a second, unfiltered view or the source soundtrack.
    const raw = await ffmpeg(['-threads', '2', '-ss', String((start - lead) / FPS), '-protocol_whitelist',
        source.startsWith('https://') ? 'https,tls,tcp' : 'file', '-i', source, '-map', '0:v:0',
        '-vf', 'fps=' + FPS + ',crop=iw/2:ih:0:0,scale=320:320,tpad=stop_mode=clone:stop=3',
        '-frames:v', String(n), '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
    if (raw.length !== n * STRIDE) throw Error('Incomplete segment');
    const filtered = await redactFrames(raw, lead, count);
    const segment = await ffmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '320x320', '-r', String(FPS),
        // Repeat already masked frames at a standard presentation cadence so
        // MSE does not mistake a low source frame rate for a gap when seeking.
        '-i', 'pipe:0', '-vf', 'fps=24', '-an', '-map_metadata', '-1', '-c:v', 'libx264', '-preset', 'veryfast',
        '-threads', '1', '-bf', '0', '-pix_fmt', 'yuv420p', '-output_ts_offset', String(start / FPS),
        '-muxdelay', '0', '-f', 'mpegts', 'pipe:1'], filtered);
    if (segment[0] !== 0x47 || segment.length % 188) throw Error('Invalid video output');
    return segment;
}
