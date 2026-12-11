import { fault } from '../roots/paths.mjs';

const err = (code, message, uncertainDelivery = false) => fault(code, message, { uncertainDelivery });

function bounded(run, { signal, timeoutMs }, onInterrupt) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false, timer;
    const finish = (e, v) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      e ? reject(e) : resolve(v);
    };
    const interrupt = code => { const e = onInterrupt(code); finish(e); controller.abort(e); };
    const abort = () => interrupt('ABORT_ERR');
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => interrupt('ETIMEDOUT'), timeoutMs);
    Promise.resolve().then(() => run({ signal: controller.signal, timeoutMs })).then(v => finish(null, v), finish);
  });
}

const checkAck = (v, m) => {
  if (v?.accepted !== true || v.messageId !== m.id) throw err('INVALID_ACK', 'Invalid acknowledgement; the recipient may have received the message', true);
  return v;
};

const ACK_TIMEOUT_MS = 10000, WAKE_TIMEOUT_MS = 60000;
export const SEND_TIMEOUT_MS = 2 * ACK_TIMEOUT_MS + WAKE_TIMEOUT_MS;

export function createRouter({ deliverToSession, wake }) {
  const waking = new Map();
  function wakeOnce(recipient, { signal, launch }) {
    signal.throwIfAborted();
    let shared = waking.get(recipient);
    if (!shared) {
      shared = { controller: new AbortController(), waiters: 0, settled: false };
      shared.pending = bounded(opts => { opts.signal.throwIfAborted(); return wake(recipient, { ...opts, launch }); },
        { signal: shared.controller.signal, timeoutMs: WAKE_TIMEOUT_MS },
        code => err(code, `Starting the recipient ${code === 'ABORT_ERR' ? 'was cancelled' : 'timed out'}`))
        .finally(() => { shared.settled = true; if (waking.get(recipient) === shared) waking.delete(recipient); });
      waking.set(recipient, shared);
    }
    shared.waiters++;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = e => {
        if (done) return;
        done = true; signal.removeEventListener('abort', abort);
        if (!--shared.waiters && !shared.settled) { if (waking.get(recipient) === shared) waking.delete(recipient); shared.controller.abort(); }
        e ? reject(e) : resolve();
      };
      const abort = () => finish(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      shared.pending.then(() => finish(), finish);
    });
  }
  return {
    accept(message, { signal, timeoutMs = SEND_TIMEOUT_MS, launch } = {}) {
      let delivering = false;
      return bounded(async opts => {
        const deliver = () => deliverToSession(message, { signal: opts.signal, timeoutMs: Math.min(opts.timeoutMs, ACK_TIMEOUT_MS) });
        delivering = true;
        try { return checkAck(await deliver(), message); }
        catch (e) {
          opts.signal.throwIfAborted();
          if (e?.uncertainDelivery || e?.remote || !['ENOENT', 'ECONNREFUSED'].includes(e?.code)) throw e;
        }
        delivering = false;
        await wakeOnce(message.recipient, { signal: opts.signal, launch });
        opts.signal.throwIfAborted();
        delivering = true;
        return checkAck(await deliver(), message);
      }, { signal, timeoutMs }, code => err(code, `${code === 'ABORT_ERR' ? 'Send cancelled' : 'Send timed out'}${delivering ? '; the recipient may have received it' : ''}`, delivering));
    },
  };
}
