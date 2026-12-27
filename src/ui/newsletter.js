import { brandLockup } from './brand-mark.js';
import { newsletterConversion } from '../newsletter-conversion.js';
import '../styles/newsletter.css';

const DISMISSED = 'lx:newsletter-dismissed';
const RESUME = 'lx:newsletter-due';
const DELAY = 5000;

function subscribed() {
    try { return document.cookie.split('; ').includes('lx_news=1'); }
    catch { return false; }
}

export function installNewsletter() {
    // Count from navigation, even on a slow device that loads the player bundle late.
    let due = performance.timeOrigin + DELAY;
    let opened = false;
    try {
        opened = sessionStorage.getItem(DISMISSED) === '1';
        const previous = Number(sessionStorage.getItem(RESUME));
        sessionStorage.removeItem(RESUME);
        if (previous > 0 && previous <= due && performance.getEntriesByType('navigation')[0]?.type === 'reload') {
            due = previous;
        }
    } catch { /* The network check still works when browser storage is blocked. */ }

    document.addEventListener('click', event => {
        if (event.target.closest?.('[data-newsletter]')) {
            document.querySelector('#directory-menu[open]')?.close();
            opened = true;
            invite('menu');
        }
        if (event.isTrusted && event.target.closest?.('a[data-storefront],a.cam-room-link,a.affiliate-card')) {
            newsletterConversion();
        }
    });
    const skip = () => opened || subscribed() || !['/', '/index.html'].includes(location.pathname) ||
        new URLSearchParams(location.search).has('play');
    const busy = () => document.hidden || document.querySelector('#age-gate-root,#image-gate-root,dialog[open],.cam-theatre:not([hidden])') ||
        document.activeElement?.matches('input,textarea,select,[contenteditable]');
    function show() {
        if (skip()) return;
        if (busy()) return setTimeout(show, 500);
        opened = true;
        invite('popup');
    }
    async function check(retry = true) {
        if (skip()) return;
        try {
            const res = await fetch('/api/newsletter/invitation', { cache: 'no-store' });
            if (res.status >= 500 && retry) return setTimeout(() => check(false), 1000);
            if (res.ok && (await res.json()).show === true) setTimeout(show, Math.max(0, due - Date.now()));
        } catch {
            // Never guess eligibility when the server cannot be reached.
            if (retry) setTimeout(() => check(false), 1000);
        }
    }
    // Overlap the IP lookup with the last second of the countdown.
    if (!skip()) setTimeout(check, Math.max(0, due - Date.now() - 1000));

    // Only the automatic age-gate reload inherits this visit's deadline.
    return () => {
        if (skip()) return;
        try { sessionStorage.setItem(RESUME, String(due)); } catch { /* Reload starts a new timer. */ }
    };
}

function invite(source) {
    if (document.querySelector('.news-invite')) return;
    const box = document.createElement('dialog');
    box.className = 'news-invite';
    box.setAttribute('aria-labelledby', 'news-title');
    box.innerHTML = `
        <div class="news-sky">
            <div class="news-mark">${brandLockup({ symbolHeight: 36, wordmarkHeight: 24 })}</div>
            <button class="news-close" aria-label="Close newsletter" autofocus>×</button>
            <svg viewBox="0 0 500 148" aria-hidden="true" preserveAspectRatio="none">
                <defs><linearGradient id="news-neon"><stop stop-color="#ff3697"/><stop offset=".48" stop-color="#b675ff"/><stop offset="1" stop-color="#40e8ff"/></linearGradient></defs>
                <g fill="none" stroke="url(#news-neon)">
                ${Array.from({ length: 22 }, (_, n) => `<path opacity="${1 - n / 26}" d="M-8 ${82+n*3} C 96 ${6+n*7} 150 ${191-n*3} 275 ${90+n*1.8} S 433 ${10+n*6} 512 ${57+n*2.6}"/>`).join('')}
                </g>
            </svg>
        </div>
        <div class="news-body">
            <div class="news-date">Spring 2027</div>
            <h2 id="news-title">Be first to watch.</h2>
            <p>Exclusive, original XR content is coming to LustXR. Get notified when models go live and new videos premiere on demand (VOD).</p>
            <form data-cs-mask>
                <label for="news-email">Email address</label>
                <input type="email" autocomplete="email" id="news-email" name="email" maxlength="254" required placeholder="you@example.com">
                <label class="news-consent"><input type="checkbox" required>
                    <span>I’m 18 or older and want LustXR promotional emails. I can unsubscribe anytime.</span>
                </label>
                <button class="news-submit">Send my confirmation <span aria-hidden="true">→</span></button>
                <div role="alert"></div>
                <small>We measure opens, clicks and site activity. <a href="/privacy" target="_blank" rel="noopener">Privacy</a></small>
            </form>
        </div>`;
    document.body.append(box);
    box.querySelector('.news-close').onclick = () => box.close();
    box.addEventListener('close', () => {
        try { sessionStorage.setItem(DISMISSED, '1'); } catch { /* Storage unavailable. */ }
        box.remove();
    });
    box.onclick = event => {
        if (event.target !== box) return;
        const rect = box.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) box.close();
    };
    const form = box.querySelector('form');
    form.onsubmit = async event => {
        event.preventDefault();
        const submit = form.querySelector('button');
        submit.disabled = true;
        try {
            const res = await fetch('/api/newsletter/signup', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: form.elements.email.value, consent: true, source })
            });
            if (!res.ok) {
                form.querySelector('[role=alert]').textContent = res.status === 400 ? 'Check your email address.' :
                    res.status === 429 ? 'Please wait before trying again.' : 'Signup is temporarily unavailable. Please try later.';
                return;
            }
            box.querySelector('.news-body').innerHTML = `<div class="news-date">Almost there</div>
                <h2 id="news-title" tabindex="-1">Check your inbox.</h2>
                <p>If you’re new to the list, follow the link in your email within 24 hours to confirm. Already subscribed? You’re all set.</p>
                <button class="news-submit">Back to browsing</button>`;
            box.querySelector('h2').focus();
            box.querySelector('.news-submit').onclick = () => box.close();
        } catch {
            form.querySelector('[role=alert]').textContent = 'Check your connection and try again.';
        } finally { submit.disabled = false; }
    };
    box.showModal();
}
