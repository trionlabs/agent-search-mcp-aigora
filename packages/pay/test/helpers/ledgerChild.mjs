// Real second process for the cap race: synthetic rows only, no key, wallet or network.
// argv: <pay dir> <name> <attempts>. Prints how many reservations it got.
// 0.20 payments against the 1.00 daily cap: the cap (S7) is reached at 5 rows, before the burst (S8).
import { openLedger } from '../../src/ledger.js';
import { evaluate } from '../../src/policy.js';
import { ROW } from '../../src/chain.js';
import { NOW, PROFILES, candidate, context, details, record } from './fixtures.js';

const [dir, name, attempts] = process.argv.slice(2);
const ledger = openLedger(dir, { now: () => NOW });
const big = candidate({ amount: '200000' });
let got = 0;
for (let step = 0; step < Number(attempts); step++) {
  const nonce = `0x${String(step).padStart(4, '0')}${name.padEnd(60, '0')}`;
  const input = { row: ROW, kind: 'payment', context: context({ candidate: big, listedPriceAtomic: '200000' }),
    profiles: PROFILES, details: details(big, { nonce }) };
  const { rowId } = ledger.reserve(evaluate(input), record({ purchaseId: `${name}-${step}`, nonce, human: true }));
  if (rowId) got++;
}
ledger.close();
process.stdout.write(String(got));
