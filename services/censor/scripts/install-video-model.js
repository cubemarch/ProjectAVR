import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { MODEL_HASH } from '../src/video.js';

const url = 'https://api.github.com/repos/notAI-tech/NudeNet/releases/assets/176831997';
const response = await fetch(url, { headers: { Accept: 'application/octet-stream' }, signal: AbortSignal.timeout(90000) });
if (!response.ok) throw Error('Censor weights request failed with HTTP ' + response.status);
const bytes = Buffer.from(await response.arrayBuffer());
if (createHash('sha256').update(bytes).digest('hex') !== MODEL_HASH) throw Error('Unexpected censor weights');
const dir = new URL('../model/', import.meta.url);
await mkdir(dir, { recursive: true });
await writeFile(new URL('320n.onnx', dir), bytes);
