import test from 'node:test';
import assert from 'node:assert/strict';
import { CLASSES } from '../src/labels.js';
import { decode, videoOptions } from '../src/detect.js';
import { FPS, redactFrames, timeline } from '../src/video.js';

const male = 'MALE_GENITALIA_EXPOSED', female = 'FEMALE_GENITALIA_EXPOSED';
const bytes = 320 * 320 * 3;
const box = { x: 44, y: 40, w: 30, h: 24, label: male };
function verdict(scores, options) {
    const tensor = new Float32Array(4 + CLASSES.length);
    tensor.set([60, 65, 40, 40]);
    for (const [label, score] of Object.entries(scores)) tensor[4 + CLASSES.indexOf(label)] = score;
    return decode(tensor, [1, tensor.length, 1], { scale: 1, padX: 0, padY: 0, width: 320, height: 320 }, options);
}
function pattern(base = 0) {
    const rgb = Buffer.alloc(bytes);
    for (let i = 0; i < bytes; i++) rgb[i] = base + i % 43;
    return rgb;
}
test('video policy selects only the two exposed genital labels before suppression', () => {
    for (const label of [male, female]) {
        const scores = { [label]: 0.09, FEMALE_BREAST_EXPOSED: 0.96 };
        assert.equal(verdict(scores, videoOptions).boxes[0].label, label);
        assert.equal(verdict(scores).boxes[0].label, 'FEMALE_BREAST_EXPOSED');
    }
    for (const label of CLASSES.filter(l => ![male, female].includes(l))) {
        const v = verdict({ [label]: 0.97 }, videoOptions);
        assert.equal(v.boxes.length, 0, label);
        assert.equal(v.whole, false);
    }
});
test('frame masks persist over a dropout and a seek boundary, but stop at a cut', async () => {
    const a = pattern(), b = pattern(180);
    let index = 0;
    const raw = Buffer.concat([a, a, a, b]);
    const out = await redactFrames(raw, 1, 3, async () => ({ boxes: index++ < (FPS <= 6 ? 2 : 1) ? [box] : [] }));
    assert.equal(index, 4);
    for (let i = 0; i < 2; i++) {
        const frame = out.subarray(i * bytes, (i + 1) * bytes);
        assert.notDeepEqual(frame.subarray(50 * 960, 51 * 960), a.subarray(50 * 960, 51 * 960));
        assert.deepEqual(frame.subarray(0, 30 * 960), a.subarray(0, 30 * 960));
    }
    assert.deepEqual(out.subarray(2 * bytes), b);
    assert.deepEqual(raw.subarray(0, bytes), a);
});
test('fast motion and edge positions keep all detected targets within the frame', async () => {
    const a = pattern();
    const boxes = [box, { ...box, x: 280, y: 295, w: 40, h: 25, label: female }];
    const out = await redactFrames(a, 0, 1, async () => ({ boxes }));
    assert.notDeepEqual(out.subarray(-90), a.subarray(-90));
    assert.deepEqual(out.subarray(100 * 960, 250 * 960), a.subarray(100 * 960, 250 * 960));
});
test('inference and decoding failures do not produce unfiltered segments', async () => {
    await assert.rejects(redactFrames(pattern(), 0, 1, async () => { throw Error('offline'); }));
    await assert.rejects(redactFrames(pattern(), 0, 1, async () => ({ whole: true, boxes: [] })));
    await assert.rejects(redactFrames(pattern(), 0, 2));
});
test('timeline spans the entire source including the fractional last second', () => {
    for (const seconds of [0.01, 3, 3.01, 24.521, 75.326, 192.96]) {
        const parts = timeline(seconds);
        assert.equal(parts.reduce((n, p) => n + p.count, 0), Math.ceil(seconds * FPS));
        for (let i = 1; i < parts.length; i++) assert.equal(parts[i - 1].start + parts[i - 1].count, parts[i].start);
    }
});
