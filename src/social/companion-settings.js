// Host-owned controls; upstream metadata is never a writable configuration.
import fs from 'node:fs';
import {assertLocalTarget,commitLocalFile} from '../pipeline/local-commit.js';
import {BridgeError} from '../errors.js';
export const COMPANION_FIELDS = Object.freeze([
  {
    "key": "memoryEnabled",
    "label": "记忆提示",
    "group": "记忆注入",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "仅控制给模型的事实提示，不停止记忆采集或隐私处理。"
  },
  {
    "key": "memoryTopK",
    "label": "事实条数",
    "group": "记忆注入",
    "type": "integer",
    "default": 4,
    "min": 1,
    "max": 8,
    "description": "每轮最多注入的稳定事实。"
  },
  {
    "key": "uncertainTopK",
    "label": "不确定条数",
    "group": "记忆注入",
    "type": "integer",
    "default": 2,
    "min": 0,
    "max": 4,
    "description": "不确定内容始终带不确定标记。"
  },
  {
    "key": "memoryMaxChars",
    "label": "记忆提示字数",
    "group": "记忆注入",
    "type": "integer",
    "default": 2000,
    "min": 400,
    "max": 4000,
    "description": "完整条目逐条装入，超出预算的条目跳过。"
  },
  {
    "key": "dialogueCapture",
    "label": "记录已送达对话",
    "group": "对话连续性",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "只记录真实送达的闲聊，不记录工具结果。关闭不删除历史。"
  },
  {
    "key": "dialogueRecall",
    "label": "召回对话片段",
    "group": "对话连续性",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "同一会话、同一成员，拒绝跨范围召回。"
  },
  {
    "key": "dialogueRetentionDays",
    "label": "片段保留天数",
    "group": "对话连续性",
    "type": "integer",
    "default": 30,
    "min": 1,
    "max": 30,
    "description": "缩短后立即缩小可见范围，下一次记录时裁剪；延长不能恢复已裁剪内容。"
  },
  {
    "key": "dialogueIdleMinutes",
    "label": "阶段分隔（分钟）",
    "group": "对话连续性",
    "type": "integer",
    "default": 360,
    "min": 30,
    "max": 360,
    "description": "送达间隔超过此值时新建阶段。"
  },
  {
    "key": "dialogueMaxTurns",
    "label": "每阶段最多轮数",
    "group": "对话连续性",
    "type": "integer",
    "default": 6,
    "min": 1,
    "max": 6,
    "description": "改变新记录的分段，不改写已有阶段。"
  },
  {
    "key": "dialogueContextTurns",
    "label": "提示最多片段",
    "group": "对话连续性",
    "type": "integer",
    "default": 4,
    "min": 1,
    "max": 4,
    "description": "每轮从至多两个阶段选择片段。"
  },
  {
    "key": "phaseRecap",
    "label": "摘录式阶段回顾",
    "group": "对话连续性",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "对未展示片段补充首尾摘录，不是模型总结，不升级为事实。"
  },
  {
    "key": "moodHints",
    "label": "持续心情提示",
    "group": "心情与表达",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "只影响闲聊语气，不改变人格或工具权限。"
  },
  {
    "key": "busyHints",
    "label": "精力与静默提示",
    "group": "心情与表达",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "描述低精力或宿主静默，不能虚构线下作息或成为拒绝回复理由。"
  },
  {
    "key": "styleFeedback",
    "label": "使用风格反馈",
    "group": "心情与表达",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "同时控制新反馈接收与既有反馈的注入。"
  },
  {
    "key": "followupEnabled",
    "label": "来源回访",
    "group": "主动回访",
    "type": "boolean",
    "default": true,
    "min": null,
    "max": null,
    "description": "仅控制有真实来源的回访；群聊随机接话概率在「设置中心 → 回复节奏」调整。"
  },
  {
    "key": "followupDelayMinutes",
    "label": "回访等待（分钟）",
    "group": "主动回访",
    "type": "integer",
    "default": 15,
    "min": 5,
    "max": 120,
    "description": "只影响新提议，不改写已排期任务。"
  },
  {
    "key": "followupTtlMinutes",
    "label": "回访有效期（分钟）",
    "group": "主动回访",
    "type": "integer",
    "default": 60,
    "min": 15,
    "max": 1440,
    "description": "从来源观察时刻计算，必须大于等待时间。"
  }
].map(Object.freeze));
const object = value => value && typeof value==='object' && !Array.isArray(value);
const fail = message => {throw new BridgeError('CONFIG_INVALID',message);};
export function createCompanionSettings({file,fsImpl=fs,defaults={}}={}){
 const baseline=Object.fromEntries(COMPANION_FIELDS.map(f=>[f.key,defaults[f.key]??f.default]));
 function validate(patch){
  if(!object(patch))fail('陪伴设置必须是对象');
  for(const [key,value] of Object.entries(patch)){
   const f=COMPANION_FIELDS.find(f=>f.key===key);
   if(!f)fail('未支持的陪伴设置：'+key);
   if(f.type==='boolean'?typeof value!=='boolean':!Number.isSafeInteger(value)||value<f.min||value>f.max)fail('陪伴设置类型或范围错误：'+key);
  }
  const next={...baseline,...patch};
  if(next.followupTtlMinutes<=next.followupDelayMinutes)fail('回访有效期必须大于等待时间');
  return next;
 }
 let settings=validate(baseline),revision=0,writable=true,error=null;
 try{
  assertLocalTarget(file,{fsImpl});if(fsImpl.statSync(file).size>16384)fail('陪伴设置文件过大');
  const saved=JSON.parse(fsImpl.readFileSync(file,'utf8'));
  if(saved.version!==1||!Number.isSafeInteger(saved.revision)||saved.revision<0||saved.revision>=Number.MAX_SAFE_INTEGER)fail('陪伴设置格式不支持');
  settings=validate(saved.settings);revision=saved.revision;
 }catch(e){if(e.code!=='ENOENT'){writable=false;error='SETTINGS_UNREADABLE';settings=Object.fromEntries(Object.entries(baseline).map(([k,v])=>[k,typeof v==='boolean'?false:v]));}}
 const snapshot=()=>({version:1,revision,writable,error,settings:{...settings},fields:COMPANION_FIELDS});
 function update(body){
  if(!writable)fail('陪伴设置存储异常，当前只读');
  if(revision>=Number.MAX_SAFE_INTEGER-1)fail('陪伴设置版本超出上限');
  if(!object(body)||Object.keys(body).some(k=>!['revision','settings'].includes(k))||body.revision!==revision)fail('设置版本已变化，请刷新后重新保存');
  const next=validate({...settings,...body.settings});
  if(!object(body.settings))fail('缺少陪伴设置');
  const candidate=JSON.stringify({version:1,revision:revision+1,settings:next});
  let before=null;try{before=fsImpl.readFileSync(file,'utf8');}catch(e){if(e.code!=='ENOENT')fail('无法读取当前陪伴设置');}
  try{commitLocalFile(file,candidate,{fsImpl});}
  catch(e){
   // A directory fsync can fail after rename. Restore only our own candidate,
   // never another writer's file; effective in-process settings remain unchanged.
   try{if(fsImpl.readFileSync(file,'utf8')===candidate){if(before===null)fsImpl.unlinkSync(file);else commitLocalFile(file,before,{fsImpl});}}catch{}
   writable=false;error='SETTINGS_COMMIT_UNCONFIRMED';throw e;
  }
  settings=next;revision+=1;return snapshot();
 }
 return {snapshot,update,get:()=>({...settings})};
}
