// Sandbox entrypoint for the Harbor Certainty Desk entry (make.fun program/v1, Node 22, stdlib only).
// The grader runs this with no network and no secrets: it stages PREDICTED.json at /bot and expects
// the same file at /output, byte for byte. Live trading is done by node/trader.mjs on our own host.
//
// Runs twice to verify byte-identical /output/PREDICTED.json. A loaded sandbox startup (~10 s) plus
// under two seconds of copy+score leaves plenty inside the 60 s wall budget.

import { copyFileSync, readFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const target = join(outDir, 'PREDICTED.json');

mkdirSync(outDir, { recursive: true });

// Refuse to hand the grader a bind file that cannot be the one we signed: it must parse, name a
// handle and carry both the resting order and its receipt.
const text = readFileSync(source, 'utf8');
const bind = JSON.parse(text);
if (typeof bind.handle !== 'string' || !bind.handle) {
  throw new Error('PREDICTED.json carries no handle');
}
if (!bind.order || typeof bind.order !== 'object' || !bind.order.client_order_id) {
  throw new Error('PREDICTED.json carries no resting bind order');
}
if (!bind.receipt || typeof bind.receipt !== 'object' || !bind.receipt.signature) {
  throw new Error('PREDICTED.json carries no signed receipt');
}
if (!/^mf1:[a-z2-7]{40}$/.test(String(bind.order.client_order_id))) {
  throw new Error('bind order id is not the mf1:<40 base32> nonce');
}

copyFileSync(source, target);
if (statSync(target).size !== Buffer.byteLength(text, 'utf8')) {
  throw new Error('PREDICTED.json did not copy whole');
}
console.log(`staged PREDICTED.json for @${bind.handle} (${statSync(target).size} bytes)`);
