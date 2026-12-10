import { test, eq, ok, runAll } from '../harness.mjs';
import { createOrchestrator } from '../../src/pipeline/orchestrator.js';

const create = () => createOrchestrator({ behavior: { get: () => ({ participation: 0.9 }) } });
const args = {key:'group:900000001',token:'test-only',decision:{layer:'L3',hint:'chat'},message:{userId:'1000000002',text:'aimlab 怎么你了（）'},intent:{kind:'chat'}};

test('已准入闲聊向模型传递当前参与意愿，消除必须被点名才接话的冲突', () => {
  const prompt = create().buildPrompt({...args,proactiveJoin:true});
  ok(prompt.includes('参与意愿=90%'));
  ok(prompt.includes('不能仅因没有@你或叫你名字就沉默'));
  ok(prompt.includes('拒绝') && prompt.includes('<SILENCE>'));
});

test('跟话使用同一参与规则；明确求助不注入主动闲聊规则', () => {
  ok(create().buildPrompt({...args,engagedJoin:true}).includes('参与意愿=90%'));
  const prompt=create().buildPrompt({...args,intent:{kind:'query'}});
  eq(prompt.includes('参与意愿=90%'),false);
});

await runAll();
