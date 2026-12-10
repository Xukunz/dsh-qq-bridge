// 离线后台适配器（测试/本地联调用）：不出网，按脚本给出文本+图片或错误。
export function createMockBackendAdapter(opts = {}) {
  const calls = [];
  const state = { reply: opts.reply ?? { text: '面板已生成', images: ['base64://AAAA'] }, fail: opts.fail ?? null, empty: false };
  return {
    kind: 'mock',
    calls,
    setReply: (reply) => { state.reply = reply; },
    setFail: (fail) => { state.fail = fail; },
    setEmpty: (empty) => { state.empty = !!empty; },
    async health() {
      return state.fail ? { ok: false, code: state.fail.code, detail: state.fail.message } : { ok: true, code: null, detail: 'mock' };
    },
    async execute(req) {
      calls.push(req);
      if (state.fail) {
        const { BridgeError } = await import('../errors.js');
        throw new BridgeError(state.fail.code, state.fail.message ?? state.fail.code, { command: req.text });
      }
      if (state.empty) return { ok: true, text: '', images: [], rejectedImages: [], raw: { status_code: -100 }, empty: true };
      return {
        ok: true,
        text: state.reply.text,
        images: (state.reply.images ?? []).map((data) => ({ kind: 'base64', data })),
        rejectedImages: [],
        raw: { status_code: 200 },
      };
    },
    isRetriable: (code) => ['BACKEND_TIMEOUT', 'BACKEND_UNREACHABLE'].includes(code),
  };
}
