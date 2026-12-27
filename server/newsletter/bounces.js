// Feed Postfix smtp journal lines over stdin. The host keeps exclusive access to the journal.
import { createInterface } from 'node:readline';
import { bounce } from './queue.js';

let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
    const match = line.match(/\b([a-z0-9]+): to=<([^>]+)>.*\bdsn=5\.\d+\.\d+, status=bounced\b/i);
    if (match && bounce(match[1], match[2])) count++;
}
console.log('Recorded hard bounces:', count);
