// Real-process fixture. It receives synthetic records only and owns no wallet,
// provider, network client or inherited user configuration.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createNodeDirectStore } from '../../src/directNodeStore.js';

process.umask(0o077);
const store = await createNodeDirectStore({ directory: process.argv[2], lockTimeoutMs: 150 });
const releases = new Map();
const jobs = new Set();
let dataBlocker;
process.send({ event: 'ready', pid: process.pid });
/** @typedef {{id:number,action:string,name?:string,hold?:boolean,ownerKey?:string,purchaseId?:string,value?:unknown,exclusive?:boolean,shared?:boolean}} FixtureRequest */
/** @param {FixtureRequest} request */
function onRequest(request) {
  const job = (async () => {
    const { id, action } = request;
    try {
      if (action === 'lock') {
        await store.locks.request(request.name, { mode: 'exclusive' }, async () => {
          process.send({ id, event: 'acquired', pid: process.pid });
          if (request.hold) await new Promise((resolve) => releases.set(request.name, resolve));
        });
        process.send({ id, event: 'completed' });
      } else if (action === 'release') {
        const release = releases.get(request.name);
        if (!release) throw new Error('fixture_lock_not_held');
        releases.delete(request.name);
        release();
        process.send({ id, event: 'released' });
      } else if (action === 'insert') {
        const version = await store.compareAndSwap(request.ownerKey, request.purchaseId, null, request.value);
        process.send({ id, event: 'inserted', version });
      } else if (action === 'read') {
        process.send({ id, event: 'read', record: await store.read(request.ownerKey, request.purchaseId) });
      } else if (action === 'dataLock') {
        if (dataBlocker) throw new Error('fixture_data_already_held');
        dataBlocker = new DatabaseSync(join(process.argv[2], 'data.sqlite'), { timeout: 0 });
        dataBlocker.exec(request.shared ? 'BEGIN; SELECT count(*) FROM records;' : request.exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
        process.send({ id, event: 'dataLocked' });
      } else if (action === 'dataRelease') {
        if (!dataBlocker) throw new Error('fixture_data_not_held');
        dataBlocker.exec('ROLLBACK'); dataBlocker.close(); dataBlocker = undefined;
        process.send({ id, event: 'dataReleased' });
      } else if (action === 'close') {
        if (releases.size || dataBlocker) throw new Error('fixture_close_while_holding');
        await store.close();
        process.send({ id, event: 'closed' });
        process.disconnect();
      } else throw new Error('fixture_unknown_action');
    } catch (error) {
      process.send({ id, event: 'rejected', code: error.code ?? error.message });
    }
  })();
  jobs.add(job);
  job.finally(() => jobs.delete(job));
}
process.on('message', onRequest);
