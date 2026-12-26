// Local operator commands only. Never expose this module as a web route.
import { getDb } from './db/index.js';

const [command, code, value, reference] = process.argv.slice(2);
const db = getDb();
const account = db.prepare('SELECT code,email,website,payout_email,streaming FROM affiliates WHERE code=?').get(code || '');
if (!account) throw new Error('Supply a valid affiliate code.');
switch (command) {
    case 'show':
        console.table([account]);
        break;
    case 'stream':
        if (!['on','off'].includes(value)) throw new Error('Expected on or off.');
        db.prepare('UPDATE affiliates SET streaming=? WHERE code=?').run(Number(value === 'on'), code);
        console.log('Stream access', value, code);
        break;
    case 'paid':
        if (!account.payout_email || !/^[1-9]\d{0,9}$/.test(value || '') || !/^[a-z0-9_-]{1,80}$/i.test(reference || '')) {
            throw new Error('A payout email, USD cents and unique transaction reference are required.');
        }
        db.prepare('INSERT INTO affiliate_payments(affiliate,cents,reference,paid) VALUES(?,?,?,?)')
            .run(code, Number(value), reference, Date.now());
        console.log('Recorded completed payment', reference, code);
        break;
    default:
        throw new Error('Use show CODE, stream CODE on|off, or paid CODE CENTS REFERENCE.');
}
