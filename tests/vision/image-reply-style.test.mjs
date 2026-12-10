import assert from 'node:assert/strict';
import test from 'node:test';
import {splitImageReply} from '../../integrations/codex-chat/chat.mjs';

test('image reply formatting stays in one bubble unless separate sends were requested',()=>{
 for (const text of ['这是谁','按三步告诉我','列三条理由','不用分三条发','请分行抄下图里的字','一条消息发完']) assert.equal(splitImageReply(text),false,text);
 for (const text of ['分三条发','把这段分成两条消息发给我','分开发给我','逐条发给我']) assert.equal(splitImageReply(text),true,text);
});
