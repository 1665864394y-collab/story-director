import {hash,object} from './model.js';
import {visibleBody,fingerprintBody,previousPatchFingerprint,legacyBodyVariants,updateVariableBlocks,directorReportBlocks,instructionBlocks,instructionSourceVariants,innerTagBlocks} from './body.js';
import {extractNsCommands,parseCommandLiteral} from '../model.js';
export {visibleBody,stripReport} from './body.js';
export const REPORT_TAG='CoopReport';
const sourceCache=new WeakMap();
const legacySourceCache=new WeakMap();
export const matchesSourceVersion=(source,version)=>!!source && (source.version===version || source.versions?.includes(version));
export const matchesUserVersion=(source,version)=>source?.userVersion===version || !!source?.userVersions?.includes(version);
export function uuid() { return globalThis.crypto?.randomUUID?.() || 'c-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2); }
export function ensureMessageIds(messages) {
    for(const message of messages) if(message && !message.sd_coop_id) message.sd_coop_id=uuid();
}
export function sourceMap(messages,{legacyStatus=false}={}) {
    const sources=new Map();let user=null;
    const cache=legacyStatus?legacySourceCache:sourceCache;
    const blocks=[...new Set(messages.filter(message=>message?.is_user).flatMap(message=>instructionBlocks(message.mes)))].slice(-8);
    const instructions=JSON.stringify(blocks);
    messages.forEach((message,index)=>{
        if(!message || !message.sd_coop_id) return;
        const salt='|'+(message.swipe_id ?? 0)+'|'+!!message.is_user;
        let cached=cache.get(message);
        if(!cached || cached.raw!==message.mes || cached.salt!==salt || cached.instructions!==instructions) {
            const options={keepImagePlaceholders:!!message.is_user,keepStatusPlaceholders:legacyStatus};
            const body=visibleBody(message.mes,options), version='v2:'+hash(fingerprintBody(message.mes,options)+salt);
            const previous=previousPatchFingerprint(message.mes,options);
            const variants=message.is_user?instructionSourceVariants(message.mes,blocks):[message.mes];
            cached={raw:message.mes,salt,instructions,body,version,versions:[...new Set([
                'v2:'+hash(fingerprintBody(message.mes,{keepImagePlaceholders:true,keepStatusPlaceholders:legacyStatus})+salt),
                ...(/<UpdateVariable\b/i.test(String(message.mes || ''))?['v2:'+hash(fingerprintBody(message.mes,{...options,legacyPatchStart:true})+salt)]:[]),
                ...(previous===null?[]:['v2:'+hash(previous+salt)]),
                // 旧版曾把状态栏占位符计入指纹；只重建已知显示标记，不信任缓存声称的旧哈希。
                ...(legacyStatus?[]:[message.mes,String(message.mes || '')+'\n<StatusPlaceHolderImpl/>'].flatMap(value=>[false,true].map(keepImagePlaceholders=>
                    'v2:'+hash(fingerprintBody(value,{...options,keepImagePlaceholders:keepImagePlaceholders || options.keepImagePlaceholders,keepStatusPlaceholders:true})+salt)))),
                ...variants.map(value=>'v2:'+hash(fingerprintBody(value,{...options,keepInstructions:true})+salt)),
                ...legacyBodyVariants(message.mes,128,options).map(value=>hash(value+salt))])]};
            cache.set(message,cached);
        }
        const source={id:message.sd_coop_id,version:cached.version,versions:cached.versions,
            index,body:cached.body,isUser:!!message.is_user,isSystem:!!message.is_system};
        if(source.isUser) user=source;
        if(user) Object.assign(source,{userId:user.id,userVersion:user.version,userVersions:user.versions,userIndex:user.index,userBody:user.body});
        sources.set(source.id,source);
    });
    return sources;
}
export const ref=source=>({id:source.id,version:source.version});
export function references(source) {
    const refs=[ref(source)];
    if(source.userId && source.userId!==source.id) refs.push({id:source.userId,version:source.userVersion});
    return refs;
}
export function safeJson(value,maxLength=60000) {
    if(String(value).length>maxLength) throw new Error('数据超出允许长度');
    return JSON.parse(value,(key,item)=>{
        if(['__proto__','constructor','prototype'].includes(key)) throw new Error('非法报告字段');
        return item;
    });
}
export function modelJson(value) {
    let body=String(value || '').trim();
    const tagged=body.match(/<CoopEvent>([\s\S]*?)<\/CoopEvent>/i);
    if(tagged) body=tagged[1].trim();
    const fence=String.fromCharCode(96).repeat(3);
    if(body.startsWith(fence)) body=body.slice(body.indexOf('\n')+1).replace(new RegExp(fence+'\\s*$'),'').trim();
    return safeJson(body);
}
export function inspectVariableReports(body) {
    let variableReport=null, sawVariableReport=false;
    for(const block of updateVariableBlocks(body)) {
        const {blocks,commandText}=innerTagBlocks(block);
        const ops=[];
        for(const {content,index} of blocks) {
            const trimmed=content.trim();
            if(!trimmed.startsWith('[')) continue;
            try {
                const patches=safeJson(trimmed);
                if(!Array.isArray(patches) || patches.length>128) continue;
                patches.forEach((patch,sub)=>{
                    if(!object(patch) || !/^\/(?:stat_data\/)?故事导演\/Coop\/回报$/.test(patch.path)) return;
                    if(patch.op==='add' || patch.op==='replace') {sawVariableReport=true;ops.push({index,sub,value:object(patch.value)?patch.value:null});}
                    else if(patch.op==='remove') {sawVariableReport=true;ops.push({index,sub,value:null});}
                });
            } catch { /* Malformed or unsafe model JSON is never executed. */ }
        }
        for(const command of extractNsCommands(commandText)) {
            if(!command.args.length) continue;
            const path=parseCommandLiteral(command.args[0]);
            if(!/^(?:stat_data\.)?故事导演\.Coop\.回报$/.test(String(path))) continue;
            if(command.type==='set' && command.args.length>=2) {
                try {const value=safeJson(command.args.at(-1));sawVariableReport=true;ops.push({index:command.index ?? 0,sub:0,value:object(value)?value:null});} catch { /* Only strict JSON report objects are accepted. */ }
            } else if(['remove','delete','unset'].includes(command.type)) {
                sawVariableReport=true;
                ops.push({index:command.index ?? 0,sub:0,value:null});
            }
        }
        ops.sort((a,b)=>(a.index-b.index) || (a.sub-b.sub));
        for(const op of ops) variableReport=op.value;
    }
    return {reports:variableReport?[variableReport]:[],cleared:sawVariableReport && !variableReport,saw:sawVariableReport};
}
export function parseReports(body,{directorOnly=false}={}) {
    const reports=[];
    const add=value=>{if(object(value) && !reports.some(report=>JSON.stringify(report)===JSON.stringify(value))) reports.push(value);};
    if(directorOnly) {
        for(const block of directorReportBlocks(body)) try {add(safeJson(block.trim()));} catch { /* Only complete data reports outside narrative and analysis are accepted. */ }
        return reports;
    }
    const inspected=inspectVariableReports(body);
    if(inspected.reports.length) return inspected.reports;
    if(inspected.cleared) return [];
    // Existing archives and in-flight replies may still contain the old transport.
    for(const block of directorReportBlocks(body)) {
        try {add(safeJson(block.trim()));} catch { /* Never execute model output. */ }
    }
    return reports;
}
export function sourceForId(messages,messageId) {
    const message=messages[messageId];
    return message?.sd_coop_id ? sourceMap(messages).get(message.sd_coop_id):null;
}
