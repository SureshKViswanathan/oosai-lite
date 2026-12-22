import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { storageGet, storageSet, storageRemove, sendRuntimeMessage } from '../../extension/src/common/browserApi.js';
import { trimSilence } from '../../extension/src/common/audioDsp.js';

describe('Cross-Browser MV3 WebExtension API Shim & Audio DSP', () => {
  afterEach(() => {
    delete globalThis.browser;
    delete globalThis.chrome;
  });

  it('works cleanly with strict Firefox/Safari Promise-only globalThis.browser (rejecting callback args)', async () => {
    const store = {};
    globalThis.browser = {
      storage: {
        local: {
          get(keys) {
            if (arguments.length > 1) throw new TypeError('Firefox browser.storage.local.get forbids callback arg');
            const out = {};
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              if (k in store) out[k] = store[k];
            }
            return Promise.resolve(out);
          },
          set(items) {
            if (arguments.length > 1) throw new TypeError('Firefox browser.storage.local.set forbids callback arg');
            Object.assign(store, items);
            return Promise.resolve();
          },
          remove(keys) {
            if (arguments.length > 1) throw new TypeError('Firefox browser.storage.local.remove forbids callback arg');
            for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
            return Promise.resolve();
          },
        },
      },
      runtime: {
        sendMessage(msg) {
          if (arguments.length > 1) throw new TypeError('Firefox browser.runtime.sendMessage forbids callback arg');
          return Promise.resolve({ echo: msg.type, ok: true });
        },
      },
    };

    await storageSet({ deviceKey: 'ff-dev-1' });
    const read = await storageGet(['deviceKey']);
    assert.equal(read.deviceKey, 'ff-dev-1');
    const msgRes = await sendRuntimeMessage({ type: 'GET_STATUS' });
    assert.deepEqual(msgRes, { echo: 'GET_STATUS', ok: true });
    await storageRemove(['deviceKey']);
    assert.deepEqual(await storageGet(['deviceKey']), {});
  });

  it('works cleanly with Chrome callback-style globalThis.chrome', async () => {
    const store = {};
    globalThis.chrome = {
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              if (k in store) out[k] = store[k];
            }
            cb(out);
          },
          set(items, cb) {
            Object.assign(store, items);
            cb();
          },
          remove(keys, cb) {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
            cb();
          },
        },
      },
      runtime: {
        lastError: null,
        sendMessage(msg, cb) {
          cb({ echo: msg.type, ok: true });
        },
      },
    };

    await storageSet({ token: 'chrome-jwt' });
    assert.equal((await storageGet(['token'])).token, 'chrome-jwt');
    assert.deepEqual(await sendRuntimeMessage({ type: 'PING' }), { echo: 'PING', ok: true });
    await storageRemove(['token']);
    assert.deepEqual(await storageGet(['token']), {});
  });

  it('trimSilence returns empty buffer on pure silence and retains active speech', () => {
    const pureSilence = new Float32Array(16000); // 1s of zeros
    assert.equal(trimSilence(pureSilence, 0.008).length, 0);

    const speech = new Float32Array(16000);
    for (let i = 4800; i < 9600; i++) {
      speech[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 16000);
    }
    const trimmed = trimSilence(speech, 0.008);
    assert.ok(trimmed.length > 4800 && trimmed.length < 16000, `Expected trimmed speech, got ${trimmed.length}`);
  });
});
