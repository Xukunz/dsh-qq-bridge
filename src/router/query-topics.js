import { inspectBareParameterAnswer } from './parameter-answers.js';
import { createPendingQuestions } from './pending-questions.js';
// Host-confirmed short-term query topics. Model-supplied owner/topic IDs never select state.
import { BridgeError } from '../errors.js';
import { normalize, byCommandSpecificity } from './catalog.js';
import { detectRepeat } from './decide.js';
import { textDomains } from './score.js';
const IDENTITY = new Set(['role', 'uid', 'server']);
const escape = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function commandSubject(command, item, all = false) {
  const target = normalize(command);
  if (target.length > 2048) return null;
  for (const form of [item.command, ...(item.aliases ?? [])]) {
    if (typeof form !== 'string' || form.length > 1024) continue;
    const pieces = normalize(form).split(/\{([a-z]+)\}/g);
    if (pieces.length === 1) { if (pieces[0] === target) return {};continue; }
    if (pieces.length > 33 || !target.startsWith(pieces[0])) continue;
    let position = pieces[0].length, valid = true;const values = {};
    for (let i=1;i<pieces.length;i+=2) {
      const name=pieces[i], suffix=pieces[i+1], last=i===pieces.length-2;
      let stop;
      if (last) { if (!target.endsWith(suffix)) { valid=false;break; }stop=target.length-suffix.length; }
      else {
        // Adjacent or multiply matching delimiters do not establish unique slot boundaries.
        if (!suffix) { valid=false;break; }
        stop=target.indexOf(suffix,position);
        if (stop<0 || target.indexOf(suffix,stop+suffix.length)>=0) { valid=false;break; }
      }
      const value=target.slice(position,stop);
      const allowed=name==='uid'?/^[0-9]{6,10}$/:/^[\p{L}\p{N}_-]{1,32}$/u;
      if (stop<position || !allowed.test(value) || (values[name] && values[name]!==value)) { valid=false;break; }
      values[name]=value;position=stop+suffix.length;
    }
    if (valid && position===target.length) return all ? values : Object.fromEntries(Object.entries(values).filter(([name])=>IDENTITY.has(name)));
  }
  return null;
}
function failure(message) {
  const err = new BridgeError('CONFIG_INVALID', message);
  err.queryTopicBoundary = true;
  return err;
}
export function createQueryTopics({ catalog, context, continuations, pendingQuestions = createPendingQuestions({context}) }) {
  const bound = new WeakMap(), previews = new WeakMap(), decisions = new WeakMap();
  const roles = [...new Set([...(catalog.roles ?? []), ...Object.values(catalog.rolesByDomain ?? {}).flat()])];
  function fixedRoles(item) {
    const literal = normalize(item.command.replace(/\{[a-z]+\}/g, ''));
    const hits = roles.filter(role => role && literal.includes(normalize(role)));
    return hits.filter(role => !hits.some(other => other !== role && normalize(other).includes(normalize(role))));
  }
  function subjectOf(command, item) {
    const subject = commandSubject(command, item), fixed = fixedRoles(item);
    if (subject && !subject.role && fixed.length === 1) subject.role = fixed[0];
    return subject;
  }
  function evidence(text) {
    const t = normalize(text);
    const matches = roles.filter(role => role && t.includes(normalize(role)));
    const rejectedRoles = matches.filter(role => new RegExp(`(?:不是|别看|不看|不要看|不用看)\\s*${escape(role)}`).test(String(text)));
    const currentRoles = matches.filter(role => !rejectedRoles.includes(role) && !matches.some(other => other !== role && normalize(other).includes(normalize(role))));
    const domains = textDomains(text, catalog.domainAliases ?? {}, catalog.rolesByDomain ?? {});
    let literal = null;
    // Unknown role values are authoritative only when the current message is a full canonical command.
    for (const item of byCommandSpecificity(catalog.items)) {
      if (!item.readonly) continue;
      const subject = commandSubject(text, { ...item, aliases: [] });
      if (subject !== null && (normalize(item.command) === t || item.command.includes('{'))) {
        literal = { domain: item.domain, subject };domains.add(item.domain);break;
      }
    }
    const uid = /(?:uid|UID)\s*[:：]?\s*(\d{6,10})(?!\d)/.exec(String(text));
    const serverDeclared=/(?:服务器|区服|服区)\s*(?:[：:]|(?:改|换)(?:成|为|到))|(?:改|换)(?:成|为)(?:服务器|区服|服区)/u.test(String(text));
    const servers=new Set();
    const serverPattern=/(?:(?:把)?(?:服务器|区服|服区)(?:改|换)(?:成|为|到)|(?:改|换)(?:成|为)(?:服务器|区服|服区)[：:]?|(?:服务器|区服|服区)[：:])\s*([\p{L}\p{N}_-]{1,32})(?=\s|[，。！？,!?；;]|$)/gu;
    let serverEnd=0;
    for(const match of String(text).matchAll(serverPattern))if(!/^(?:查一下|查询|看看|看一下)$/u.test(match[1])){servers.add(match[1]);serverEnd=match.index+match[0].length;}
    const serverTail=String(text).slice(serverEnd).trim().replace(/^[，。！？,!?；;]\s*/u,'');
    const clearServerTail=!serverTail||/^(?:查一下|查询|看看|看一下|查|看)(?:面板|数据|伤害)?[，。！？,!?；;]*$/u.test(serverTail);
    const subject = { ...(currentRoles.length === 1 ? { role: currentRoles[0] } : {}), ...(uid ? { uid: uid[1] } : {}), ...(servers.size===1 ? {server:[...servers][0]} : {}), ...(literal?.subject ?? {}) };
    return { subject, roles: currentRoles, rejectedRoles, domains: [...domains], literal, serverDeclared, serverConflict:serverDeclared&&(servers.size!==1||!clearServerTail) };
  }
  function inputEvidence(text,sources=[]) {
    const current=evidence(text),domain=current.domains.length===1?current.domains[0]:null;
    const group=sources.map(source=>({source,value:evidence(source.text)}));
    const domainSwitch=Boolean(domain&&group.some(({value})=>value.domains.some(d=>d!==domain)));
    // A domain in a separate fragment also qualifies adjacent domainless UID/server values.
    const previous=group.filter(({value})=>!domain||value.domains.length===1&&value.domains[0]===domain||!value.domains.length&&!domainSwitch);
    const values={role:new Set(),uid:new Set(),server:new Set(),domain:new Set()},conflicts=[];
    if(current.serverConflict)conflicts.push('server');
    if(domainSwitch)for(const name of ['role','uid','server'])if(!current.subject[name]&&group.some(({value})=>value.subject[name])&&!previous.some(({value})=>value.subject[name]))conflicts.push(name);
    for(const {source,value} of previous) {
      for(const name of ['role','uid','server'])if(value.subject[name])values[name].add(value.subject[name]);
      for(const role of value.roles)values.role.add(role);
      for(const match of source.text.matchAll(/(?:uid)\s*[:：]?\s*(\d{6,10})(?!\d)/giu))values.uid.add(match[1]);
      for(const d of value.domains)values.domain.add(d);
      if(value.serverConflict&&!current.subject.server)conflicts.push('server');
    }
    const subject={...current.subject};
    for(const name of ['role','uid','server']) {
      if(current.subject[name]||(name==='role'&&current.roles.length)||(name==='server'&&current.serverDeclared))continue;
      if(values[name].size===1)subject[name]=[...values[name]][0];else if(values[name].size>1)conflicts.push(name);
    }
    const domains=current.domains.length?current.domains:[...values.domain];
    if(!current.domains.length&&domains.length>1)conflicts.push('domain');
    return {value:{...current,subject,domains,roles:current.roles.length?current.roles:subject.role?[subject.role]:[]},conflicts};
  }
  function preview({ key, message, intent = {}, correction }) {
    const base = context.snapshot(key, { userId: message.userId });
    const { topics } = context.topicSnapshot(key, { userId: message.userId });
    const corrected=correction?.key===key&&correction?.userId===message.userId&&typeof correction.text==='string'?correction:null;
    const effectiveText=corrected?String(message.text??'').replace(/^(?:换|改)(?:成|为)\s*/u,''):message.text??'';
    const initial=evidence(effectiveText);
    let continuation=null;
    if(intent.continuation&&!initial.literal&&!message.replyTo) {
      if(!continuations)throw failure('连续来源没有宿主验证器');
      continuation=continuations.describe(intent.continuation);
      if(continuation.key!==key||continuation.userId!==message.userId||continuation.messageId!==message.messageId)throw failure('连续来源不属于本条请求');
    }
    const combined=inputEvidence(effectiveText,corrected?[]:continuation?.sources??[]),current=combined.value;
    const markedServer = /^(?:改|换)(?:成|为)(?:服务器|区服|服区)/u.test(String(message.text??''))?evidence(message.text):null;
    if(markedServer?.subject.server)current.subject.server=markedServer.subject.server;
    const priorInput=corrected?inputEvidence(corrected.text,(continuation?.sources??corrected.fragments??[]).filter(s=>s.key===key&&s.userId===message.userId&&typeof s.text==='string')):null;
    let prior=priorInput?.value;
    if(corrected?.offlineQuery){
      const saved=corrected.offlineQuery;checkOffline(saved,{key,message:{userId:message.userId,messageId:corrected.messageId,text:corrected.text,replyTo:saved.replyTo,atList:saved.atList}});
      prior={...prior,subject:{...saved.subject,...prior.subject},domains:prior.domains.length?prior.domains:saved.domain?[saved.domain]:[],roles:prior.roles.length?prior.roles:saved.subject.role?[saved.subject.role]:[]};
    }
    const priorDomain=prior?.domains.length===1?prior.domains[0]:null;
    const followup = detectRepeat(message.text) || /^(再看|那|换|改|它|这个|那个|刚才|接着|继续|还是|也)/.test(String(message.text ?? '').trim());
    const openQuestions=pendingQuestions.snapshot(key,{userId:message.userId});
    const independentNatural=current.domains.length===1&&current.subject.uid&&current.subject.server&&/(?:查|查询|数据)/u.test(String(message.text??''));
    const parameterReference=message.replyTo?pendingQuestions.reference(key,{userId:message.userId,messageId:message.replyTo}):null;
    const parameterAnswer=!current.literal&&!initial.subject.uid&&!initial.serverDeclared&&!independentNatural&&!corrected&&!followup?inspectBareParameterAnswer({text:effectiveText,catalog,roles,domains:current.domains,allQuestions:openQuestions,questions:message.replyTo?(parameterReference.status==='confirmed'?[parameterReference.question]:[]):openQuestions}):null;
    const parameterFields=parameterAnswer?Object.keys(parameterAnswer.values).filter(name=>!intent.kind||['query','clarify'].includes(intent.kind)&&intent.answerFields?.includes(name)):[];
    if(parameterAnswer?.eligibleQuestionIds.length) {
      for(const name of parameterFields)current.subject[name]=parameterAnswer.values[name];
      combined.conflicts=combined.conflicts.filter(name=>!parameterFields.includes(name));
    }
    let question=null,questionAmbiguous=false,questionUnavailable=false,questionChoices=[],questionParents=[];
    if(!current.literal&&!independentNatural&&!corrected) {
      if(message.replyTo) {
        const ref=pendingQuestions.reference(key,{userId:message.userId,messageId:message.replyTo});
        if(ref.status==='confirmed')question=ref.question;
        else if(ref.status!=='missing')questionUnavailable=true;
        else {const legacy=context.replyReference?.(key,{userId:message.userId,messageId:message.replyTo});if(legacy?.managedQuestion||['invalidated','ambiguous','expired','foreign'].includes(legacy?.status))questionUnavailable=true;}
      } else {
        const text=String(message.text??'').trim();
        const independent=current.domains.length===1&&current.subject.uid&&current.subject.server&&/(?:查|查询|数据)/u.test(text);
        const answerLike=!independent&&(Boolean(parameterAnswer?.eligibleQuestionIds.length)||followup||current.serverDeclared||/^(?:uid)\s*[:：]?\s*\d{6,10}[，。！？,!?]?$/iu.test(text)||current.roles.some(role=>normalize(text)===normalize(role)));
        if(answerLike) {
          let matching=openQuestions.filter(q=>!q.choices?.length&&(!parameterAnswer||parameterAnswer.eligibleQuestionIds.includes(q.id))&&(!current.domains.length||!q.domain||current.domains.includes(q.domain)));
          const exact=current.subject.uid?matching.filter(q=>q.subject.uid===current.subject.uid):[];
          if(exact.length)matching=exact;
          const wrappers=openQuestions.filter(q=>q.choices?.length&&q.choices.length===matching.length&&q.choices.every(c=>matching.some(m=>m.id===c.id&&m.revision===c.revision)));
          const parameterWrappers=parameterAnswer?openQuestions.filter(q=>q.choices?.length&&parameterAnswer.eligibleQuestionIds.includes(q.id)):[];
          if(parameterWrappers.length===1)question=parameterWrappers[0];
          else if(parameterWrappers.length>1)questionAmbiguous=true;
          else if(wrappers.length===1)question=wrappers[0];
          else if(matching.length===1) {
            const referring=openQuestions.filter(q=>q.choices?.some(c=>c.id===matching[0].id&&c.revision===matching[0].revision));
            if(referring.length===1)question=referring[0];else if(referring.length>1)questionAmbiguous=true;else question=matching[0];
          } else if(matching.length>1){questionAmbiguous=true;questionChoices=matching.map(q=>({id:q.id,revision:q.revision}));}
        }
      }
    }
    if(question?.choices?.length) {
      questionChoices=question.choices;
      let matching=openQuestions.filter(q=>questionChoices.some(c=>c.id===q.id&&c.revision===q.revision)&&(!current.domains.length||!q.domain||current.domains.includes(q.domain)));
      const wantedUid=current.subject.uid??question.subject.uid;
      const exact=wantedUid?matching.filter(q=>q.subject.uid===wantedUid):[];
      if(wantedUid)matching=exact;
      if(matching.length===1) {
        const parent=matching[0];questionParents=[{id:parent.id,revision:parent.revision}];questionChoices=[];
        question={...question,domain:question.domain??parent.domain,subject:{...parent.subject,...question.subject},candidates:parent.candidates,command:parent.command};
      } else {questionAmbiguous=true;if(!matching.length)questionUnavailable=true;}
    }
    const correctionQuestion=corrected?.questionInput;
    if(!current.literal&&!independentNatural&&correctionQuestion?.key===key&&correctionQuestion.userId===message.userId) {
      const primary={...correctionQuestion.question,previousRequestId:correctionQuestion.originRequestId};
      const saved=pendingQuestions.describe(key,{userId:message.userId,...primary});
      questionParents=correctionQuestion.questionParents.map(s=>({...s,previousRequestId:correctionQuestion.originRequestId}));
      for(const selector of questionParents)pendingQuestions.assert(key,{userId:message.userId,...selector});
      question={...saved,...primary,domain:correctionQuestion.domain,subject:correctionQuestion.subject,candidates:correctionQuestion.candidates,command:correctionQuestion.command};
    }
    const questionSources=[];
    if(question)for(const selector of [{id:question.id,revision:question.revision,previousRequestId:question.previousRequestId},...questionParents]) {
      const q=pendingQuestions.describe(key,{userId:message.userId,...selector});
      questionSources.push({key,userId:message.userId,kind:'message',messageId:q.sourceMessageId,text:q.text},...q.dependencies);
      const ack=q.ackMessageIds.find(messageId=>context.replyReference(key,{userId:message.userId,messageId}).status==='confirmed');
      if(ack)questionSources.push({key,userId:message.userId,kind:'reply',messageId:ack,requestId:q.requestId});
    }
    const inputSources=current.literal||independentNatural?[]:[...questionSources,...(continuation?.sources??[]).map(s=>({...s,kind:'message'})),...(corrected?.fragments??[]).map(s=>({...s,kind:'message'})),...(correctionQuestion?.dependencies??[])];
    if(!current.literal&&!independentNatural&&corrected?.messageId)inputSources.push({key,userId:message.userId,kind:'message',messageId:corrected.messageId,text:corrected.text});
    let candidates = topics, selected = null, status = 'none';
    let replyReference=null;
    let referencedQuestion=null;
    if (message.replyTo&&!question&&!questionUnavailable) {
      const observed = base.recentTurns.filter(turn => turn.messageId === message.replyTo);
      const reply=context.replyReference?.(key,{messageId:message.replyTo,userId:message.userId})??{status:'missing'};
      const originalSources=topics.flatMap(topic=>topic.sources.filter(source=>source.messageId===message.replyTo)
        .map(source=>({...topic,command:source.command,subject:source.subject,domain:source.domain})));
      if(reply.status==='confirmed') {
        const collision=observed.length>1||observed.some(turn=>!turn.isBot)||originalSources.length>0;
        replyReference={messageId:message.replyTo,status:collision?'ambiguous':'confirmed',kind:reply.kind,revision:reply.revision,used:false};
        if(collision)candidates=[];
        else if(reply.kind==='query')candidates=[{id:reply.topicId,command:reply.command,subject:reply.subject,domain:reply.domain,sources:[{messageId:reply.sourceMessageId}]}];
        else {
          const live=new Set(topics.map(topic=>topic.id));
          candidates=reply.candidates.filter(candidate=>live.has(candidate.id)).map(candidate=>({...candidate,sources:candidate.sourceMessageIds.map(messageId=>({messageId}))}));
          referencedQuestion={question:reply.question,candidates:candidates.map(c=>c.id),sourceMessageId:reply.sourceMessageId,askedAt:reply.confirmedAt};
        }
      } else {
        const ambiguous=observed.length>1||observed.some(turn=>turn.isBot||turn.userId!==message.userId);
        const original=context.requestReference(key,{messageId:message.replyTo,userId:message.userId});
        candidates=reply.status==='missing'&&!ambiguous&&original.status==='confirmed'?original.candidates:[];
        replyReference={messageId:message.replyTo,status:candidates.length?'confirmed':reply.status,kind:'request',used:false};
      }
      status = candidates.length ? 'referenced' : 'unavailable-reference';
    }
    if(question) {
      const live=new Set(topics.map(t=>t.id));
      candidates=question.candidates.filter(c=>live.has(c.id)).map(c=>({...c,sources:(c.sourceMessageIds??c.sources?.map(s=>s.messageId)??[]).map(messageId=>({messageId}))}));
      if(question.candidates.length&&!candidates.length)questionUnavailable=true;
      referencedQuestion={question:question.question,candidates:candidates.map(c=>c.id),sourceMessageId:question.sourceMessageId,askedAt:question.createdAt};
      replyReference=message.replyTo?{messageId:message.replyTo,status:'confirmed',kind:'pending',used:true}:null;
      status='pending-answer';
    } else if(questionUnavailable){candidates=[];status='unavailable-reference';}
    if (current.domains.length) candidates = candidates.filter(t => current.domains.includes(t.domain));
    candidates = candidates.filter(t => !current.rejectedRoles.includes(t.subject.role));
    if (current.roles.length === 1) candidates = candidates.filter(t => t.subject.role === current.roles[0]);
    if (current.subject.uid) candidates = candidates.filter(t => t.subject.uid === current.subject.uid);
    if (current.literal) { status = 'current-command';candidates = []; }
    else if (current.roles.length > 1 || current.domains.length > 1) { status = 'multiple-targets';candidates = []; }
    else if (message.replyTo || followup || Object.keys(current.subject).length || current.domains.length) {
      if (candidates.length === 1) { selected = candidates[0];status = 'selected'; }
      else if (candidates.length > 1) status = 'ambiguous';
      else if (Object.keys(current.subject).length || current.domains.length) status = 'current-target';
      else if (status !== 'unavailable-reference') status = 'unresolved';
    } else candidates = [];
    // An explicit host-owned pending correction is its own source; unrelated
    // confirmed history and its clarification cannot replace or obscure it.
    if (corrected) {
      selected = null;candidates = [];
      status = current.literal ? 'current-command' : current.roles.length > 1 || current.domains.length > 1 ? 'multiple-targets' : 'corrected-request';
    }
    if(replyReference?.status==='confirmed'&&selected&&!corrected) {
      replyReference.used=true;
      if(replyReference.kind==='request')replyReference.sourceRevision=selected.sourceRevision;
    }
    const needsClarification = intent.kind === 'clarify'
      || questionAmbiguous || questionUnavailable
      || Boolean(parameterAnswer?.status==='unmatched'&&message.replyTo)
      || Boolean(parameterAnswer&&intent.kind&&['query','clarify','direct'].includes(intent.kind)&&parameterFields.length<Object.keys(parameterAnswer.values).length)
      || Boolean(parameterAnswer&&question&&!question.domain&&current.domains.length!==1&&!selected?.domain)
      || combined.conflicts.length>0
      || Boolean(priorInput?.conflicts.some(name=>name==='domain'?current.domains.length!==1:!current.subject[name]))
      || Boolean(corrected && /(?:服务器|区服|服区)/u.test(String(message.text??'')) && !current.subject.server)
      || status === 'ambiguous'
      || (['unavailable-reference','unresolved'].includes(status) && !current.literal && !Object.keys(current.subject).length);
    const domain = current.domains.length === 1 ? current.domains[0] : selected?.domain ?? question?.domain ?? priorDomain ?? null;
    const sameDomain = !domain || selected?.domain === domain;
    const subject = { ...(sameDomain ? selected?.subject ?? {} : {}), ...(priorDomain&&priorDomain===domain?prior.subject:{}), ...(question?.domain===domain?question.subject:{}), ...current.subject };
    const view = {
      ...base, lastExecutedDomain: base.lastDomain, lastDomain: domain, lastCommand: selected?.command ?? question?.command ?? (prior?.literal&&priorDomain===domain?corrected.text:null), subject,
      pendingQuestions:openQuestions,
      pendingClarify: current.literal || corrected || questionAmbiguous || questionUnavailable ? null : referencedQuestion ?? (openQuestions.length===1?{question:openQuestions[0].question,candidates:openQuestions[0].candidates.map(c=>c.id),sourceMessageId:openQuestions[0].sourceMessageId,askedAt:openQuestions[0].createdAt}:openQuestions.length?null:base.pendingClarify?.managedQuestion?null:base.pendingClarify),
      queryTopic: { status, parameterAnswer:parameterAnswer?{status:parameterAnswer.status,fields:Object.keys(parameterAnswer.values)}:null, inputSources,questionChoices,questionParents,question:question?{id:question.id,revision:question.revision,...(question.previousRequestId?{previousRequestId:question.previousRequestId}:{})}:null, continuation:continuation?{used:true,sources:continuation.sources}:null, reference:replyReference, correctionOf:corrected, topicId: selected?.id ?? null, needsClarification,
        candidates: candidates.map(t => ({ id: t.id, domain: t.domain, command:t.command, subject: t.subject, sourceMessageIds: t.sources.map(s => s.messageId) })),
        current: { roles: current.roles, rejectedRoles: current.rejectedRoles, domains: current.domains, literal: Boolean(current.literal) },
      },
    };
    // Freeze only the source interpretation, not unrelated new group messages.
    const scoped=Boolean(question||questionAmbiguous||questionChoices.length||parameterAnswer);
    previews.set(view,{key,userId:message.userId,messageId:message.messageId??null,text:String(message.text??''),replyTo:message.replyTo??null,
      values:parameterAnswer?{...parameterAnswer.values}:{},
      signature:scoped?JSON.stringify({domain:view.lastDomain,command:view.lastCommand,subject:view.subject,question:view.queryTopic.question,parents:questionParents,choices:questionChoices,
        candidates:view.queryTopic.candidates,reference:replyReference,sources:inputSources,
        parameterQuestions:parameterAnswer?openQuestions.filter(q=>parameterAnswer.eligibleQuestionIds.includes(q.id)).map(q=>({id:q.id,revision:q.revision})):[]}):null});
    return view;
  }
  function binding(request) {
    const value = bound.get(request);
    if (!value) throw new BridgeError('AGENT_TOKEN_INVALID', '查询话题没有绑定到可信请求');
    return value;
  }
  function assertActive(request) {
    const data=binding(request),topic=data.view.queryTopic;
    if(data.assertOffline){data.assertOffline();return;}
    if(topic.question) {
      for(const selector of [topic.question,...topic.questionParents])pendingQuestions.assert(request.key,{userId:data.message.userId,...selector,requestId:request.id});
      if(topic.topicId) {
        const chosen=topic.candidates.find(c=>c.id===topic.topicId),live=context.topicSnapshot(request.key,{userId:data.message.userId}).topics.find(t=>t.id===topic.topicId);
        if(!chosen||!live?.sources.some(s=>s.command===chosen.command&&chosen.sourceMessageIds.includes(s.messageId)))throw failure('原澄清候选已经失效，请重新确认');
      }
    }
  }
  function validateCommand(request, command, item) {
    const data = binding(request), view = data.view, topic = view.queryTopic;
    assertActive(request);
    if(topic.continuation?.used)continuations.assert(data.continuation);
    if(topic.reference?.used&&!topic.question) {
      if(topic.reference.kind==='request') {
        const source=context.requestReference(request.key,{messageId:topic.reference.messageId,userId:data.message.userId});
        if(source.status!=='confirmed'||!source.candidates.some(c=>c.id===topic.topicId&&c.command===view.lastCommand&&c.sourceRevision===topic.reference.sourceRevision))throw failure('引用的原请求已失效或归属不唯一，请重新确认参数');
      } else {
        const source=context.replyReference(request.key,{messageId:topic.reference.messageId,userId:data.message.userId});
        if(source.status!=='confirmed'||source.revision!==topic.reference.revision)throw failure('引用的原回复已失效或归属不唯一，请重新确认参数');
        if(source.kind==='clarify') {
          const chosen=topic.candidates.find(c=>c.id===topic.topicId&&c.command===view.lastCommand);
          const live=context.topicSnapshot(request.key,{userId:data.message.userId}).topics.find(t=>t.id===topic.topicId);
          if(!chosen||!live?.sources.some(s=>s.command===chosen.command&&chosen.sourceMessageIds.includes(s.messageId)))throw failure('澄清引用的原候选已失效，请重新确认参数');
        }
      }
    }
    if (topic.needsClarification) throw failure('当前追问的话题或必要条件不唯一，请先向原请求者澄清');
    const subject = subjectOf(command, item);
    if (subject === null) throw failure('无法核实命令槽位，请先核对目录或澄清');
    if (detectRepeat(data.message.text) && view.lastCommand) {
      const canonical = value => {
        const slots = commandSubject(value, item, true);
        if (slots === null) return null;
        let result = item.command;
        for (const [name, field] of Object.entries(slots)) result = result.replaceAll(`{${name}}`, field);
        return result.includes('{') ? null : normalize(result);
      };
      if (!canonical(view.lastCommand) || canonical(command) !== canonical(view.lastCommand)) throw failure('本条要求重复原查询，不能换成另一项操作或参数');
    }

    if (view.lastDomain && view.lastDomain !== item.domain && item.domain !== 'general') throw failure('本条明确游戏或原话题与命令不一致');
    const expectedRoles = topic.current.roles.length ? topic.current.roles : (view.subject.role ? [view.subject.role] : []);
    const sameFamilySource = !topic.current.roles.length && view.lastCommand && commandSubject(view.lastCommand, item) !== null;
    for (const role of fixedRoles(item)) {
      if (topic.current.rejectedRoles.includes(role) || (!expectedRoles.includes(role) && !sameFamilySource)) throw failure('固定目录命令的角色与本条或原话题不一致');
    }
    for (const [name, value] of Object.entries(subject)) {
      const explicitRoles = topic.current.roles;
      if (name === 'role' && topic.current.rejectedRoles.includes(value)) throw failure('本条已明确否定该角色');
      const domainRoles = catalog.rolesByDomain?.[item.domain];
      if (name === 'role' && roles.includes(value) && Array.isArray(domainRoles) && !domainRoles.includes(value)) throw failure('角色与该命令的游戏域不一致');
      if (name === 'role' && explicitRoles.length > 1) {
        if (!explicitRoles.includes(value)) throw failure('命令角色不在本条明确列出的对象中');
      } else if (!view.subject[name] || normalize(view.subject[name]) !== normalize(value)) {
        throw failure('命令槽位缺少本条或原成员有效话题的确认依据，不能猜参');
      }
    }
    return true;
  }
  const plain=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
  const fields=(v,allowed)=>plain(v)&&Object.keys(v).every(k=>allowed.includes(k));
  const str=(v,max=128)=>typeof v==='string'&&v.length>0&&v.length<=max;
  const strings=(v,max=32)=>Array.isArray(v)&&v.length<=max&&v.every(x=>str(x,2048));
  const domains=new Set(catalog.items.map(item=>item.domain));
  const subjectOK=v=>fields(v,['role','uid','server'])&&Object.values(v).every(x=>str(x,256));
  function offlineGuard(assertActive){
    if(typeof assertActive!=='function')throw failure('恢复查询缺少宿主来源守卫');
    return ()=>{const result=assertActive();if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw failure('恢复来源守卫必须同步');}if(result!==true)throw failure('恢复查询来源已经失效');};
  }
  function checkOffline(view,request){
    const allowed=['version','key','userId','messageId','text','replyTo','atList','kind','botUserId','domain','lastCommand','subject','current','needsClarification','candidates','sources'];
    if(!fields(view,allowed)||view.version!==1||view.key!==request.key||view.userId!==request.message.userId||view.messageId!==(request.message.messageId??null)||view.text!==String(request.message.text??'')||view.replyTo!==(request.message.replyTo??null)||JSON.stringify(view.atList)!==JSON.stringify(request.message.atList??[])||!strings(view.atList)||!['query','clarify','chat','direct'].includes(view.kind)||!str(view.botUserId)||view.domain!==null&&!domains.has(view.domain)||view.lastCommand!==null&&!str(view.lastCommand,2048)||!subjectOK(view.subject)||typeof view.needsClarification!=='boolean')throw failure('恢复查询解释不属于原消息或结构无效');
    const c=view.current;
    if(!fields(c,['roles','rejectedRoles','domains','literal'])||!strings(c.roles)||!strings(c.rejectedRoles)||!strings(c.domains)||c.domains.some(d=>!domains.has(d))||typeof c.literal!=='boolean')throw failure('恢复查询当前槽位结构无效');
    if(!Array.isArray(view.candidates)||view.candidates.length>32||view.candidates.some(t=>!fields(t,['id','domain','command','subject','sourceMessageIds'])||!str(t.id)||!domains.has(t.domain)||!str(t.command,2048)||!subjectOK(t.subject)||!strings(t.sourceMessageIds)))throw failure('恢复查询候选结构无效');
    const explicit=evidence(request.message.text);
    for(const [name,value] of Object.entries(explicit.subject))if(!view.subject[name]||normalize(view.subject[name])!==normalize(value))throw failure('恢复槽位与原文明示参数不一致');
    if(explicit.domains.length===1&&view.domain!==explicit.domains[0])throw failure('恢复游戏域与原文不一致');
    if(explicit.roles.length&&JSON.stringify([...explicit.roles].map(normalize).sort())!==JSON.stringify([...c.roles].map(normalize).sort()))throw failure('恢复角色范围与原文不一致');
    if(explicit.rejectedRoles.some(role=>!c.rejectedRoles.includes(role)))throw failure('恢复解释丢失原文否定范围');
    if(!Array.isArray(view.sources)||view.sources.length>32||view.sources.some(d=>!fields(d,['kind','key','userId','messageId'])||!['message','reply'].includes(d.kind)||d.key!==view.key||d.userId!==(d.kind==='message'?view.userId:view.botUserId)||!str(d.messageId)))throw failure('恢复查询来源身份无效');
  }
  return {
    preview,
    captureDecision(view) {
      const source=previews.get(view);if(!source)throw failure('判别预览不是宿主生成的来源');
      const handle=Object.freeze({});decisions.set(handle,source);return handle;
    },
    observe:event=>pendingQuestions.observe(event),
    watchInput(input,requestId,callback) {
      const view=preview(input),topic=view.queryTopic;
      return pendingQuestions.watch(input.key,topic.question?[topic.question,...topic.questionParents].map(s=>({userId:input.message.userId,...s,requestId})):[],callback);
    },
    watch(request,callback) {
      const data=binding(request),topic=data.view.queryTopic;
      return pendingQuestions.watch(request.key,topic.question?[topic.question,...topic.questionParents].map(s=>({userId:data.message.userId,...s,requestId:request.id})):[],callback);
    },
    correctionContext(request) {
      assertActive(request);const data=binding(request),v=data.view,t=v.queryTopic;if(!t.question)return null;
      return {key:request.key,userId:data.message.userId,originRequestId:request.id,question:t.question,questionParents:t.questionParents,domain:v.lastDomain,subject:v.subject,candidates:t.candidates,command:v.lastCommand,dependencies:[...t.inputSources,{key:request.key,userId:data.message.userId,kind:'message',messageId:data.message.messageId,text:data.message.text}]};
    },
    pendingExists(key,userId,selector){return pendingQuestions.snapshot(key,{userId}).some(q=>q.id===selector.questionId&&q.revision===selector.revision);},
    cancelPending(event,control,{dryRun=false}={}) {
      const own=pendingQuestions.snapshot(event.key,{userId:event.userId});let targets=[];
      if(control.all)targets=own;
      else if(control.questionTargets?.length)targets=own.filter(q=>control.questionTargets.some(s=>s.id===q.id&&s.revision===q.revision));
      else if(event.replyTo){const ref=pendingQuestions.reference(event.key,{userId:event.userId,messageId:event.replyTo});if(ref.status==='confirmed')targets=ref.question.choices.length?own.filter(q=>ref.question.choices.some(s=>s.id===q.id&&s.revision===q.revision)):[ref.question];}
      else if(dryRun||!control.cancelled)targets=own.filter(q=>!q.choices.length);
      if(!control.all&&targets.length>1)return {ambiguous:true,candidates:targets.map(q=>({questionId:q.id,revision:q.revision,messageId:q.sourceMessageId,text:q.question})),pendingCancelled:0};
      if(dryRun)return {pendingCancelled:0,candidates:targets.map(q=>({questionId:q.id,revision:q.revision,messageId:q.sourceMessageId,text:q.question}))};
      let pendingCancelled=0;for(const q of targets)pendingCancelled+=Math.max(context.invalidateReplyReferences(event.key,{requestId:q.requestId}),pendingQuestions.invalidate(event.key,{requestId:q.requestId}))>0?1:0;
      return {pendingCancelled};
    },
    isCompleteCommand:text=>Boolean(evidence(text).literal),
    invalidateRequest(request) {return Math.max(context.invalidateReplyReferences(request.key,{requestId:request.id}),pendingQuestions.invalidate(request.key,{requestId:request.id}));},
    invalidateSource(key,selector,options) {return Math.max(context.invalidateReplyReferences(key,selector,options),pendingQuestions.invalidate(key,selector));},
    bind(request, intent, {correction,assertSources} = {}) {
      const message = structuredClone(request.message), correctionInput=correction?structuredClone(correction):undefined;
      let decision=null,changed=false;
      if(intent?.contextDecision) {
        decision=decisions.get(intent.contextDecision);
        if(!decision||decision.key!==request.key||decision.userId!==message.userId||decision.messageId!==(message.messageId??null)||decision.text!==String(message.text??'')||decision.replyTo!==(message.replyTo??null))throw failure('判别来源不属于当前原消息');
        const current=previews.get(preview({key:request.key,message,correction:correctionInput}));
        changed=decision.signature!==current.signature;
      } else if(['judge','direct-invitation'].includes(intent?.source)&&['query','clarify','direct'].includes(intent?.kind))throw failure('判别缺少宿主来源决定');
      const view=preview({key:request.key,message,intent,correction:correctionInput});
      if(changed) {
        const explicit=evidence(message.text),confirmed=Object.fromEntries(Object.entries(decision.values).filter(([name])=>intent.answerFields?.includes(name)));
        view.subject={...explicit.subject,...confirmed};view.lastDomain=explicit.domains.length===1?explicit.domains[0]:null;view.lastCommand=null;view.pendingClarify=null;
        Object.assign(view.queryTopic,{status:'changed-sources',contextChanged:true,question:null,questionParents:[],questionChoices:[],topicId:null,candidates:[],reference:null,inputSources:[],continuation:null,correctionOf:null,needsClarification:true,
          current:{roles:explicit.roles,rejectedRoles:explicit.rejectedRoles,domains:explicit.domains,literal:Boolean(explicit.literal)}});
      }
      bound.set(request, { key: request.key, message, continuation:intent?.continuation, intent: { kind: intent?.kind, source:intent?.source }, view,extraOfflineSources:correctionInput?.offlineQuery?structuredClone(correctionInput.offlineSources??[]):[],assertSources });
    },
    offlineView(request,{botUserId}={}){
      assertActive(request);const data=binding(request),v=data.view,t=v.queryTopic,m=data.message;
      const result={version:1,key:request.key,userId:m.userId,messageId:m.messageId??null,text:String(m.text??''),replyTo:m.replyTo??null,atList:[...(m.atList??[])],kind:data.intent.kind,botUserId,domain:v.lastDomain,lastCommand:v.lastCommand,subject:structuredClone(v.subject),current:structuredClone(t.current),needsClarification:t.needsClarification,candidates:structuredClone(t.candidates),sources:this.deliverySources(request,botUserId)};
      checkOffline(result,request);return result;
    },
    bindOffline(request,{view,assertActive,assertSources}={}){
      const guard=offlineGuard(assertActive);guard();checkOffline(view,request);
      const v=structuredClone(view),message=structuredClone(request.message);
      const restored={lastDomain:v.domain,lastCommand:v.lastCommand,subject:v.subject,pendingClarify:null,pendingQuestions:[],recentTurns:[],lastExecutedDomain:null,cooling:false,cooldownUntil:0,contextBoost:0,roles:[],servers:[],queryTopic:{status:'offline-confirmed',needsClarification:v.needsClarification,current:v.current,candidates:v.candidates,topicId:null,inputSources:[],question:null,questionParents:[],questionChoices:[],continuation:null,reference:null,correctionOf:null,parameterAnswer:null}};
      bound.set(request,{key:request.key,message,intent:{kind:v.kind,source:'offline-work'},view:restored,assertOffline:guard,offlineSources:v.sources,assertSources:assertSources??guard});
    },
    deliverySources(request,botUserId){
      assertActive(request);const data=binding(request);
      if(data.offlineSources){if(data.offlineSources.some(d=>d.kind==='reply'&&d.userId!==botUserId))throw failure('恢复查询的机器人身份已变化');return structuredClone(data.offlineSources);}
      const t=data.view.queryTopic,raw=[...t.inputSources];
      if(t.reference?.used)raw.push({kind:t.reference.kind==='request'?'message':'reply',key:request.key,userId:data.message.userId,messageId:t.reference.messageId});
      const selected=t.candidates.find(c=>c.id===t.topicId);if(selected)for(const messageId of selected.sourceMessageIds??[])raw.push({kind:'message',key:request.key,userId:data.message.userId,messageId});
      return [...raw.filter(d=>d.messageId).map(d=>({kind:d.kind,key:request.key,userId:d.kind==='reply'?botUserId:data.message.userId,messageId:d.messageId})),...(data.extraOfflineSources??[])];
    },
    recordRecovered(request,fact,item,{messageId}={}){
      assertActive(request);if(!fact||fact.key!==request.key||fact.userId!==request.message.userId||!item||!messageId)throw failure('补送ACK缺少原成员事实');
      const subject=subjectOf(fact.command,item);if(subject===null)return null;
      const topic=context.rememberTopic(fact.key,{userId:fact.userId,domain:item.domain,command:fact.command,subject,sourceMessageId:fact.messageId,requestId:request.id});
      if(topic)context.recordReplyReference(fact.key,{messageId,userId:fact.userId,requestId:request.id,sourceMessageId:fact.messageId,kind:'query',topicId:topic.id,command:fact.command,domain:item.domain,subject});
      return topic;
    },
    snapshot(request) { return structuredClone(binding(request).view); },
    validateCommand, assertActive,
    recordQuery(request, command, item, {messageId} = {}) {
      validateCommand(request, command, item);
      const data = binding(request), subject = subjectOf(command, item) ?? {};
      // Tool completion alone cannot establish the user's game/topic.
      if (data.view.lastDomain !== item.domain) return null;
      const topic = context.rememberTopic(data.key, { userId: data.message.userId, domain: item.domain, command, subject, sourceMessageId: data.message.messageId, requestId:request.id });
      if(topic&&messageId)context.recordReplyReference(data.key,{messageId,userId:data.message.userId,requestId:request.id,sourceMessageId:data.message.messageId,kind:'query',topicId:topic.id,command,domain:item.domain,subject});
      if(messageId&&data.view.queryTopic.question)for(const selector of [data.view.queryTopic.question,...data.view.queryTopic.questionParents])pendingQuestions.resolve(data.key,{userId:data.message.userId,...selector,requestId:request.id});
      if(messageId&&(data.offlineSources||data.extraOfflineSources?.length)){const sources=data.offlineSources??data.extraOfflineSources;const linked=pendingQuestions.snapshot(data.key,{userId:data.message.userId}).filter(q=>sources.some(d=>d.kind==='message'&&d.messageId===q.sourceMessageId)&&q.ackMessageIds.some(id=>sources.some(d=>d.kind==='reply'&&d.messageId===id))).sort((a,b)=>b.choices.length-a.choices.length);for(const q of linked)pendingQuestions.resolve(data.key,{userId:data.message.userId,id:q.id,revision:q.revision,requestId:request.id});}
      context.markQueried(data.key, { userId: data.message.userId, domain: item.domain, command });
      return topic;
    },
    recordReply(request, text, {messageId} = {}) {
      const data = binding(request);
      if (data.intent.source==='request-control' || !data.view.queryTopic.needsClarification || typeof text !== 'string' || !text.trim()) return;
      if(data.view.queryTopic.parameterAnswer&&!['query','clarify'].includes(data.intent.kind))return;
      assertActive(request);
      context.markClarify(data.key, { userId: data.message.userId, question: text,
        candidates: data.view.queryTopic.candidates.map(t => t.id), sourceMessageId: data.message.messageId, managedQuestion:Boolean(messageId) });
      if(messageId) {
        context.recordReplyReference(data.key,{messageId,userId:data.message.userId,requestId:request.id,sourceMessageId:data.message.messageId,kind:'clarify',question:text,candidates:data.view.queryTopic.candidates,managedQuestion:true});
        const q=pendingQuestions.record(data.key,{userId:data.message.userId,requestId:request.id,sourceMessageId:data.message.messageId,ackMessageId:messageId,question:text,text:data.message.text,domain:data.view.lastDomain,subject:data.view.subject,candidates:data.view.queryTopic.candidates,choices:data.view.queryTopic.questionChoices,dependencies:data.view.queryTopic.inputSources,command:data.view.lastCommand,...(data.assertSources?{assertSource:data.assertSources}:{})});
        if(q&&data.view.queryTopic.question)for(const selector of [data.view.queryTopic.question,...data.view.queryTopic.questionParents])pendingQuestions.resolve(data.key,{userId:data.message.userId,...selector,requestId:request.id});
      }
    },
  };
}

export function buildQueryTopicContext(view) {
  return `【查询话题】${JSON.stringify({ lastDomain: view.lastDomain, lastCommand: view.lastCommand,
    subject: view.subject, pendingClarify: view.pendingClarify, pendingQuestions:view.pendingQuestions, ...view.queryTopic })}`;
}
