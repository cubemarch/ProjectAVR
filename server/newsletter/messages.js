import { BRAND } from '../../brand.js';
import { publicOrigin } from '../mail/providers.js';

export const OWNER = 'david@lustxr.com';
export const support = 'contact@lustxr.com';
export const copy = {
    launch: ['Spring 2027 at ' + BRAND, 'A new season in XR', 'Exclusive, original XR shows arrive in spring 2027. Join us live or watch on demand, on your schedule.'],
    releases: ['A new XR release is available', 'New on demand', 'A new original XR video is ready to watch. Visit the library to explore the latest release.'],
    exclusives: ['New exclusive content on ' + BRAND, 'An exclusive premiere', 'Discover the newest addition to our exclusive XR collection, available on demand.'],
    live: ['A live XR show has started', 'Live now in XR', 'A model is broadcasting a public show now. Check the room for availability and access details.']
};

const esc = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

export function message(job, postal) {
    const base = publicOrigin() + '/api/newsletter/';
    const link = action => base + action + '/' + job.id;
    const promo = Boolean(job.campaign);
    const owner = job.kind === 'notice';
    const [subject, heading, body] = promo ? copy[job.kind] : owner
        ? ['New confirmed newsletter signup', 'New subscriber', job.email + ' confirmed their ' + BRAND + ' newsletter subscription.']
        : ['Confirm your ' + BRAND + ' email subscription', 'One last step', 'You requested email updates about our original live XR shows and on-demand premieres coming in spring 2027. Confirm your address to join the list.'];
    const action = owner ? 'Open dashboard' : promo ? (job.kind === 'live' ? 'Visit the live room' : 'Explore ' + BRAND) : 'Confirm my email';
    const url = owner ? publicOrigin() + '/marketing' : link(promo ? 'click' : 'confirm');
    const note = owner ? 'Subscriber notification' : promo ? 'Advertisement · For adults 18 and over' :
        'This invitation expires in 24 hours. If you didn’t request it, ignore this email and you won’t be subscribed.';
    const unsubscribe = owner ? null : link('unsubscribe');
    const footer = '1-888-383-6767 · ' + support;
    const text = [heading, body, action + ' — ' + url, note, BRAND, footer, postal,
        unsubscribe && 'Unsubscribe — ' + unsubscribe].filter(Boolean).join('\n\n');
    const html = `<!doctype html><html lang="en"><body style="margin:0;background:#0a0912;color:#faf8ff;font:16px/1.6 Arial,sans-serif">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:28px 12px">
    <div style="margin:auto;max-width:540px;background:#181625;border:1px solid #383352;border-radius:22px;overflow:hidden">
    <div style="height:6px;background:#9765ff;background-image:linear-gradient(100deg,#ff399c,#9160ff,#42ddff)"></div>
    <div style="padding:32px"><div style="font-weight:bold;font-size:24px;color:#f58dc6">${BRAND}</div>
    <h1 style="font-size:32px;line-height:1.15;letter-spacing:-1px;margin:26px 0 12px">${esc(heading)}</h1>
    <p style="color:#dbd8eb">${esc(body)}</p>
    <p style="margin:28px 0"><a href="${esc(url)}" style="display:inline-block;background:#7244d9;color:white;text-decoration:none;padding:14px 24px;border-radius:12px;font-weight:bold">${esc(action)} →</a></p>
    <p style="font-size:13px;color:#bbb6ce">${esc(note)}</p>
    <div style="border-top:1px solid #39354a;padding-top:18px;color:#bbb6ce;font-size:13px">
    <a style="color:#d0c1ff" href="tel:+18883836767">1-888-383-6767</a> · <a style="color:#d0c1ff" href="mailto:${support}">${support}</a>
    ${postal ? '<br>' + esc(postal) : ''}
    ${unsubscribe ? '<br><a style="color:#d0c1ff" href="' + esc(unsubscribe) + '">Unsubscribe</a>' : ''}
    </div></div></div></td></tr></table>
    ${promo ? '<img width="1" height="1" alt="" src="' + esc(link('open')) + '">' : ''}</body></html>`;
    return { to: owner ? OWNER : job.email, subject, html, text, bulk: promo,
        headers: promo ? { 'List-Unsubscribe': '<' + unsubscribe + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {} };
}
