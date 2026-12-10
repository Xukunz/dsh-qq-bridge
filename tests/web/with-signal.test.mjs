import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withSignal} from '../../src/web/transport.js';

// 2026-11-25 回放实测：取消后 Playwright 的 waitForLoadState 在浏览器关闭时才 reject，未被接住导致整个进程崩溃。
test('an already-aborted signal still swallows the late rejection of the wrapped promise', async () => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const controller = new AbortController();
    controller.abort();
    const late = new Promise((_, reject) => setTimeout(() => reject(new Error('Target page, context or browser has been closed')), 20));
    await assert.rejects(withSignal(late, controller.signal), {code: 'WEB_ABORTED'});
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
