// Candidate values only. Ownership comes from live host questions; intent grants no new permissions.
import {normalize} from './catalog.js';
const UID=/^\d{6,10}$/;
const token=value=>/^[\p{L}\p{N}_-]{1,32}$/u.test(value)&&(!/^\d+$/.test(value)||value.length<6);
function fields(question){return {uid:/uid|账号|帐号/iu.test(question),server:/服务器|区服|服区|哪个服|什么服/u.test(question)};}
export function inspectBareParameterAnswer({text,catalog,questions,allQuestions=questions,roles=[],domains=[]}) {
 if(!questions.length||typeof text!=='string'||text.length>96)return null;
 let raw=text.replace(/[\uFF01-\uFF5E]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xfee0)).replace(/\u3000/g,' ').trim();
 if(/^(?:例如|比如|举例|他说|她说|原话是)/u.test(raw))return null;
 const aliases=Object.values(catalog.domainAliases??{}).flat().filter(x=>typeof x==='string'&&x).sort((a,b)=>b.length-a.length);
 let strippedDomain=false;
 for(const alias of aliases){if(raw.toLowerCase().startsWith(alias.toLowerCase())&&/^[\s:：]/u.test(raw.slice(alias.length))){raw=raw.slice(alias.length).replace(/^[\s:：]+/u,'');strippedDomain=true;break;}}
 if(roles.some(role=>normalize(role)===normalize(raw)))return null;
 let values;
 if(UID.test(raw))values={uid:raw};
 else {
  const parts=raw.split(/[\s,，]+/u);
  if(parts.length===2&&UID.test(parts[0])&&token(parts[1]))values={uid:parts[0],server:parts[1]};
  else if(parts.length===2&&token(parts[0])&&UID.test(parts[1]))values={uid:parts[1],server:parts[0]};
  else if(parts.length===1&&token(raw))values={server:raw};
  else return null;
 }
 if(values.server&&roles.some(role=>normalize(role)===normalize(values.server)))delete values.server;
 if(!Object.keys(values).length||domains.length&&!strippedDomain&&!values.uid)return null;
 const compatible=questions.filter(q=>(!domains.length||!q.domain||domains.includes(q.domain))&&Object.values(fields(q.question)).some(Boolean));
 if(!compatible.length)return null;
 const supports=(q,name)=>q.choices?.length&&q.choices.some(c=>allQuestions.some(p=>p.id===c.id&&p.revision===c.revision&&p.subject[name]))
  ||catalog.items.some(item=>item.readonly&&(!q.domain||item.domain===q.domain)&&[item.command,...(item.aliases??[])].some(form=>typeof form==='string'&&form.includes(`{${name}}`)));
 const names=Object.keys(values),eligible=compatible.filter(q=>names.some(name=>fields(q.question)[name])&&names.every(name=>supports(q,name)));
 return {values,eligibleQuestionIds:eligible.map(q=>q.id),status:eligible.length?'candidate':'unmatched'};
}
