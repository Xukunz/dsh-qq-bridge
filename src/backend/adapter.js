// 后台查询适配器的统一门面（api-spec §10.3）：上层只依赖 BackendAdapter 接口。
//
// 公开发行版不附带任何具体的后台查询传输，适配器恒为 `disabled`：查询工具直接返回
// BACKEND_DISABLED（模型会告诉用户"查询暂不可用"），聊天链路不受影响。
// 如需接入自己的查询后端，实现同样的 {kind, execute, health, isRetriable} 接口并在此处返回即可；
// 测试/本地联调可用 `./mock.js` 的 createMockBackendAdapter。
import { BridgeError } from '../errors.js';

/**
 * @param {{backend?:object, config?:object, log?:object}} _deps
 * @returns {{kind:string, execute:Function, health:Function, isRetriable:Function}}
 */
export function createBackendAdapter(_deps = {}) {
  return {
    kind: 'disabled',
    execute: async () => { throw new BridgeError('BACKEND_DISABLED', '后台查询未启用'); },
    health: async () => ({ ok: false, code: 'BACKEND_DISABLED', detail: '未接入后台查询' }),
    isRetriable: () => false,
  };
}
