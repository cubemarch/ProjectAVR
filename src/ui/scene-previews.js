import { icons } from './icons.js';
import { openAgeGate } from './age-gate.js';
import { AFFILIATE_LINK_REL } from '../catalog/affiliates.js';
import { EVENTS, track } from '../analytics.js';

const ROOT = '/api/scene-previews';
const PAGE = 24;

export function previewShelfHtml() {
    return `<section class="shelf affiliate-shelf" id="full-scene-previews" aria-labelledby="preview-title">
        <div class="shelf-head">
            <h2 id="preview-title">Full Scene Previews</h2>
            <span class="vrporn-disclosure">Paid links</span>
            <div class="vrporn-tools" hidden>
                <input type="search" maxlength="100" placeholder="Search previews" aria-label="Search previews">
                <select aria-label="Filter previews by studio"><option value="">All studios</option></select>
            </div>
        </div>
        <p class="vrporn-status" role="status">Loading previews…</p>
        <div class="shelf-viewport" hidden>
            <button type="button" class="shelf-arrow prev" aria-label="Previous previews">${icons.chevronLeft({ size: 24 })}</button>
            <div class="shelf-track"></div>
            <button type="button" class="shelf-arrow next" aria-label="Next previews">${icons.chevronRight({ size: 24 })}</button>
        </div>
        <dialog class="preview-player" aria-labelledby="preview-name">
            <header><h3 id="preview-name"></h3>
                <button type="button" data-close aria-label="Close preview">${icons.close()}</button>
            </header>
            <video controls playsinline preload="none"></video>
            <p role="status"></p>
            <footer><button type="button" data-stereo>Show both eyes</button>
                <a class="preview-paid" target="_blank" rel="${AFFILIATE_LINK_REL}"></a>
            </footer>
        </dialog>
    </section>`;
}

function duration(seconds) {
    const n = Math.floor(seconds);
    return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
}

export async function initPreviews(shelf) {
    const status = shelf.querySelector('.vrporn-status');
    const viewport = shelf.querySelector('.shelf-viewport');
    const rail = shelf.querySelector('.shelf-track');
    const input = shelf.querySelector('input');
    const select = shelf.querySelector('select');
    const dialog = shelf.querySelector('dialog');
    const video = dialog.querySelector('video');
    const message = dialog.querySelector('p');
    const stereo = dialog.querySelector('[data-stereo]');
    let items, covered, hls, generation = 0;

    try {
        const res = await fetch(ROOT, { cache: 'no-store' });
        if (!res.ok) throw Error();
        ({ items, covered } = await res.json());
        if (!items.length || typeof covered !== 'boolean') throw Error();
    } catch {
        status.textContent = 'Previews are temporarily unavailable.';
        return;
    }

    function paidLink(link, scene) {
        link.href = ROOT + '/' + scene.id + '/full';
        link.textContent = 'Full scene at ' + scene.brand + ' ↗';
        link.onclick = event => {
            if (covered) {
                event.preventDefault();
                if (dialog.open) dialog.close();
                openAgeGate();
                return;
            }
            track(EVENTS.AFFILIATE_CLICK, { program: 'full-scene-previews', partner: scene.brand, from: 'preview' });
        };
    }

    function stop() {
        generation++;
        hls?.destroy();
        hls = null;
        video.onerror = null;
        video.pause();
        video.removeAttribute('src');
        video.removeAttribute('poster');
        video.load();
    }
    dialog.addEventListener('close', stop);
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    window.addEventListener('pagehide', () => { if (dialog.open) dialog.close(); });
    stereo.onclick = () => {
        const both = video.classList.toggle('both-eyes');
        stereo.textContent = both ? 'Show one eye' : 'Show both eyes';
    };

    async function play(scene) {
        const current = ++generation;
        const base = ROOT + '/' + scene.id;
        dialog.querySelector('h3').textContent = scene.title;
        paidLink(dialog.querySelector('a'), scene);
        stereo.hidden = covered;
        video.classList.remove('both-eyes');
        stereo.textContent = 'Show both eyes';
        video.poster = base + '/cover';
        video.muted = covered;
        message.textContent = covered ? 'Preparing a muted, AI-masked preview…' : 'Loading preview…';
        dialog.showModal();
        const fail = () => {
            if (current !== generation) return;
            message.textContent = 'Preview unavailable. Close the player and try again.';
            stop();
        };
        video.onerror = fail;
        video.onplaying = () => {
            message.textContent = covered ? 'AI masking is active. Verify your age for the original trailer with sound.' : 'Original VR trailer';
        };
        try {
            if (!covered) video.src = base + '/original.mp4';
            else if (video.canPlayType('application/vnd.apple.mpegurl')) video.src = base + '/masked.m3u8';
            else {
                const { default: Hls } = await import('hls.js');
                if (current !== generation || !dialog.open) return;
                if (!Hls.isSupported()) return fail();
                hls = new Hls({ maxBufferLength: 9, maxMaxBufferLength: 12, lowLatencyMode: false });
                hls.on(Hls.Events.ERROR, (_, e) => { if (e.fatal) fail(); });
                hls.loadSource(base + '/masked.m3u8');
                hls.attachMedia(video);
            }
            await video.play();
        } catch (err) {
            if (current !== generation) return;
            if (err.name === 'NotAllowedError') message.textContent = 'Press play to start the preview.';
            else fail();
        }
    }

    function card(scene) {
        const item = document.createElement('article');
        item.className = 'preview-card';
        item.innerHTML = `<button type="button" class="preview-play">
            <span class="preview-art"><img loading="lazy" decoding="async" alt="">
                <span class="preview-action">${icons.play({ size: 16 })} Preview</span>
                <time></time>
            </span><strong></strong>
        </button><a class="preview-paid" target="_blank" rel="${AFFILIATE_LINK_REL}"></a>`;
        const image = item.querySelector('img');
        image.onerror = () => { image.hidden = true; };
        image.src = ROOT + '/' + scene.id + '/cover';
        item.querySelector('strong').textContent = scene.title;
        item.querySelector('time').textContent = duration(scene.duration);
        item.querySelector('button').onclick = () => play(scene);
        paidLink(item.querySelector('a'), scene);
        return item;
    }

    for (const studio of new Set(items.map(item => item.brand))) select.add(new Option(studio, studio));
    let matches, offset;
    function more() {
        const batch = matches.slice(offset, offset + PAGE);
        rail.append(...batch.map(card));
        offset += batch.length;
    }
    function filter() {
        const term = input.value.trim().toLowerCase();
        matches = items.filter(item => (!select.value || item.brand === select.value) && item.title.toLowerCase().includes(term));
        offset = 0;
        rail.replaceChildren();
        more();
        rail.scrollLeft = 0;
        viewport.hidden = !matches.length;
        status.textContent = matches.length ? matches.length.toLocaleString() + (matches.length === 1 ? ' preview' : ' previews') +
            (covered ? ' · AI masking on' : '') : 'No matches. Try a different title or studio.';
    }
    rail.addEventListener('scroll', () => {
        if (offset < matches.length && rail.scrollLeft + 2 * rail.clientWidth >= rail.scrollWidth) more();
    }, { passive: true });
    input.oninput = filter;
    select.onchange = filter;
    shelf.querySelector('.vrporn-tools').hidden = false;
    filter();
}
