const ANALYSIS_TAGS=new Set(['analysis','build','think','thinking']);
function matchOpenTagAt(text,pos) {
    const re=/<([a-zA-Z_][\w-]*)(?=[\s>/])[^<>]*>/y;
    re.lastIndex=pos;
    const m=re.exec(text);
    return m?{tag:m[1].toLowerCase(),rawTag:m[1],end:pos+m[0].length}:null;
}
function startsWithJson(text,from,end=text.length) {
    let i=from;
    while(i<end && /\s/.test(text[i])) i++;
    return i<end && (text[i]==='[' || text[i]==='{');
}
function atLineStart(text,pos) {
    let k=pos-1;
    while(k>=0 && (text[k]===' ' || text[k]==='\t')) k--;
    return k<0 || text[k]==='\n' || text[k]==='\r';
}
function matchCloseTagAt(text,pos,lowerTag) {
    if(text[pos]!=='<' || text[pos+1]!=='/') return -1;
    const start=pos+2;
    if(text.slice(start,start+lowerTag.length).toLowerCase()!==lowerTag) return -1;
    let j=start+lowerTag.length;
    while(j<text.length && /\s/.test(text[j])) j++;
    return text[j]==='>'?j+1:-1;
}
// JS and JSON strings both escape the next character with a backslash.
function quotedEnd(text, start, limit) {
    const quote=text[start];
    for(let i=start+1;i<limit;i++) {
        if(text[i]==='\\') i++;
        else if(text[i]===quote) return i+1;
    }
    return limit;
}
function findCloseTag(text,from,lowerTag,{jsonStrings=false,nested=false}={}) {
    let depth=1;
    for(let i=from;i<text.length;) {
        const ch=text[i];
        if(jsonStrings && ch==='"') {i=quotedEnd(text,i,text.length);continue;}
        if(ch==='<') {
            if(text[i+1]==='/') {
                const end=matchCloseTagAt(text,i,lowerTag);
                if(end>=0) {
                    depth--;
                    if(!nested || depth===0) return {start:i,end};
                    i=end;continue;
                }
            } else if(nested) {
                const open=matchOpenTagAt(text,i);
                if(open?.tag===lowerTag) {depth++;i=open.end;continue;}
            }
        }
        i++;
    }
    return null;
}
function findCoopReportClose(text,from) {
    const jsonStrings=startsWithJson(text,from);
    for(let i=from;i<text.length;) {
        const ch=text[i];
        if(jsonStrings && ch==='"') {i=quotedEnd(text,i,text.length);continue;}
        if(ch==='<') {
            const close=matchCloseTagAt(text,i,'coopreport');
            if(close>=0) return {start:i,end:close};
            const open=matchOpenTagAt(text,i);
            if(open && (open.tag==='content' || open.tag==='coopreport' || open.tag==='updatevariable')) return null;
        }
        i++;
    }
    return null;
}
function findCloseTagOrUv(text,from,lowerTag) {
    for(let i=from;i<text.length;) {
        const ch=text[i];
        if(ch==='"') {i=quotedEnd(text,i,text.length);continue;}
        if(ch==='<' && text[i+1]==='/') {
            const end=matchCloseTagAt(text,i,lowerTag);
            if(end>=0) return {end,uvEnd:-1};
            if(lowerTag!=='updatevariable') {
                const uvEnd=matchCloseTagAt(text,i,'updatevariable');
                if(uvEnd>=0) return {end:-1,uvEnd};
            }
        }
        i++;
    }
    return {end:-1,uvEnd:-1};
}
function matchFenceAt(text,pos) {
    const ch=text[pos];
    if(ch==='~') {
        if(!atLineStart(text,pos)) return null;
        let len=0;
        while(text[pos+len]==='~') len++;
        return len>=3?{ch,len,lineScoped:true}:null;
    }
    if(ch==='`') {
        let len=0;
        while(text[pos+len]==='`') len++;
        return len>=3?{ch,len,lineScoped:atLineStart(text,pos)}:null;
    }
    return null;
}
function findFenceEnd(text,pos,fence,limit=text.length) {
    let i=pos+fence.len;
    if(fence.lineScoped) {
        while(i<limit && text[i]!=='\n' && text[i]!=='\r') i++;
        if(i<limit && text[i]==='\r') i++;
        if(i<limit && text[i]==='\n') i++;
        while(i<limit) {
            let j=i;
            while(j<limit && (text[j]===' ' || text[j]==='\t')) j++;
            if(j<limit && text[j]===fence.ch) {
                let run=0;
                while(j+run<limit && text[j+run]===fence.ch) run++;
                if(run>=fence.len) {
                    let end=j+run;
                    while(end<limit && (text[end]===' ' || text[end]==='\t')) end++;
                    if(end>=limit || text[end]==='\r' || text[end]==='\n') return end;
                }
            }
            while(i<limit && text[i]!=='\n' && text[i]!=='\r') i++;
            if(i<limit && text[i]==='\r') i++;
            if(i<limit && text[i]==='\n') i++;
        }
        return limit;
    }
    while(i<limit) {
        if(text[i]===fence.ch) {
            let run=0;
            while(i+run<limit && text[i+run]===fence.ch) run++;
            i+=run;
            if(run>=fence.len) return i;
            continue;
        }
        i++;
    }
    return limit;
}
// Quoted values, fenced examples and JS comments are opaque to each variable-block scanner.
function variableTokenEnd(text, pos, limit) {
    const ch=text[pos];
    if(ch==='/') {
        if(text[pos+1]==='/') {
            let i=pos+2;
            while(i<limit && !/[\r\n\u2028\u2029]/.test(text[i])) i++;
            return i;
        }
        if(text[pos+1]==='*') {
            const close=text.indexOf('*/',pos+2);
            return close<0?limit:Math.min(close+2,limit);
        }
    }
    const fence=matchFenceAt(text,pos);
    if(fence) return findFenceEnd(text,pos,fence,limit);
    // Some cards write short English notes between blocks (e.g. "Alice's album").
    if(ch==="'" && /[a-z]/i.test(text[pos-1] || '') && /[a-z]/i.test(text[pos+1] || '')) return pos;
    if(ch==='"' || ch==="'" || ch==='`') return quotedEnd(text,pos,limit);
    return pos;
}
function scanVariableEnd(text,from) {
    for(let i=from;i<text.length;) {
        const ch=text[i];
        const tokenEnd=variableTokenEnd(text,i,text.length);
        if(tokenEnd>i) {i=tokenEnd;continue;}
        if(ch==='<') {
            const uvEnd=matchCloseTagAt(text,i,'updatevariable');
            if(uvEnd>=0) return uvEnd;
            const open=matchOpenTagAt(text,i);
            if(open) {
                if(ANALYSIS_TAGS.has(open.tag)) {
                    const close=findCloseTag(text,open.end,open.tag,{nested:true});
                    if(close) {i=close.end;continue;}
                    return -1;
                }
                if(startsWithJson(text,open.end)) {
                    const res=findCloseTagOrUv(text,open.end,open.tag);
                    if(res.uvEnd>=0) return res.uvEnd;
                    if(res.end>=0) {i=res.end;continue;}
                    return -1;
                }
            }
        }
        i++;
    }
    return -1;
}
/** Story evidence must survive display-only decoration and director cleanup. */
export function stripReport(body) {
    const {text,variableRanges,reportRanges}=scanTopLevel(body,{ignoreFences:true,keepInstructions:true});
    const ranges=reportRanges.filter(r=>!variableRanges.some(v=>r.from>=v.from && r.from<v.to));
    if(!ranges.length) return text.trim();
    let result=text;
    for(const r of ranges.reverse()) result=result.slice(0,r.from)+result.slice(r.to);
    return result.trim();
}

export function legacyVisibleBody(body) {
    return stripReport(body).replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/gi,'')
        .replace(/<story_director_status>[\s\S]*?<\/story_director_status>/gi,'')
        .replace(/<!--\s*故事导演自检[\s\S]*?-->/g,'')
        .replace(/<故事导演(?:自检|审查|审查说明)>[\s\S]*?<\/故事导演(?:自检|审查|审查说明)>/g,'').trim();
}

// AutoInstructionAppender 会在发送下一轮时清掉历史消息的这些附加指令。
const instructionPattern = /<!--AIA_VISIBLE_START-->[\s\S]*?<!--AIA_VISIBLE_END-->|<!--\s*\[System Note\][\s\S]*?-->|<div class="aia-(?:stealth|visible)-cmd">\[System Note:[\s\S]*?<\/div>|<aia-cmd\b[^>]*>[\s\S]*?<\/aia-cmd>/gi;
export function instructionBlocks(body) {
    return [...String(body || '').matchAll(instructionPattern)].map(match=>match[0]);
}
export function instructionSourceVariants(body,blocks) {
    const raw=String(body || ''),clean=raw.replace(instructionPattern,''),variants=new Set([raw]);
    for(const block of blocks) {
        // 记忆插件可能把原输入包在这个标签里；只还原实际见过的指令块，不信任缓存里的旧哈希。
        if(clean.includes('</本轮用户输入>')) variants.add(clean.replace(/\s*<\/本轮用户输入>/,()=> '\n\n'+block+'\n</本轮用户输入>'));
        variants.add(clean.trimEnd()+'\n\n'+block);
    }
    return [...variants];
}

const LEGACY_VARIABLE_PAYLOAD_START=/^\s*(?:<(?:Analysis|JSONPatch)\b|_\.(?:set|add|assign|insert)\s*\(|\[\s*\{)/i;
const PREVIOUS_VARIABLE_PAYLOAD_START=/^\s*(?:<(?:Analysis|JSON[_-]?Patch)(?=[\s>/])|<(?!content(?=[\s>/]))[a-zA-Z_][\w-]*\b[^<>]*>\s*\[\s*(?:\{|\])|_\.(?:set|add|assign|insert)\s*\(|\[\s*\{|`{3,}|~{3,})/i;
const ADDITIONAL_PAYLOAD_START=/^\s*(?:\/[*/]|<(?:build|think|thinking)(?=[\s>/])|_\.(?:remove|delete|unset)\s*\()/i;
const VARIABLE_PAYLOAD_START=new RegExp(PREVIOUS_VARIABLE_PAYLOAD_START.source+'|'+ADDITIONAL_PAYLOAD_START.source,'i');
const ADDED_VARIABLE_BLOCK=new RegExp('<UpdateVariable(?=[\\s>/])[^<>]*>'+ADDITIONAL_PAYLOAD_START.source.slice(1),'i');

function scanTopLevel(raw,{ignoreFences=false,keepInstructions=false,payloadStart=VARIABLE_PAYLOAD_START}={}) {
    let text=String(raw || '');
    if(!keepInstructions) text=text.replace(instructionPattern,'');
    const analysisRanges=[], variableRanges=[], reportRanges=[];
    let contentDepth=0, pendingUv=null;
    for(let i=0;i<text.length;) {
        if(ignoreFences) {
            const fence=matchFenceAt(text,i);
            if(fence) {i=findFenceEnd(text,i,fence);continue;}
        }
        if(text[i]!=='<') {i++;continue;}
        const closeContent=matchCloseTagAt(text,i,'content');
        if(closeContent>=0) {
            pendingUv=null;contentDepth=Math.max(0,contentDepth-1);i=closeContent;continue;
        }
        const closeUv=matchCloseTagAt(text,i,'updatevariable');
        if(closeUv>=0) {
            if(!contentDepth && pendingUv!==null) {
                variableRanges.push({from:pendingUv,to:closeUv,closed:true});
                pendingUv=null;
            }
            i=closeUv;continue;
        }
        const open=matchOpenTagAt(text,i);
        if(!open) {i++;continue;}
        if(ANALYSIS_TAGS.has(open.tag)) {
            const close=findCloseTag(text,open.end,open.tag,{nested:true});
            if(close) {analysisRanges.push([i,close.end]);i=close.end;continue;}
            const story=text.slice(open.end).search(/<content\b|###\s*正文/i);
            if(story>=0) {analysisRanges.push([i,open.end+story]);i=open.end+story;continue;}
            analysisRanges.push([i,text.length]);break;
        }
        if(open.tag==='content') {pendingUv=null;contentDepth++;i=open.end;continue;}
        if(open.tag==='updatevariable' && !contentDepth) {
            if(payloadStart.test(text.slice(open.end))) {
                pendingUv=null;
                const end=scanVariableEnd(text,open.end);
                if(end>=0) {variableRanges.push({from:i,to:end,closed:true});i=end;continue;}
                variableRanges.push({from:i,to:text.length,closed:false});break;
            }
            pendingUv=i;i=open.end;continue;
        }
        if(open.tag==='coopreport' && !contentDepth) {
            const close=findCoopReportClose(text,open.end);
            if(close) {
                reportRanges.push({from:i,to:close.end,innerFrom:open.end,innerTo:close.start,closed:true});
                i=close.end;continue;
            }
            if(!/<(?:content|coopreport|updatevariable)(?=[\s>/])/i.test(text.slice(open.end))) {
                reportRanges.push({from:i,to:text.length,innerFrom:open.end,innerTo:text.length,closed:false});
            }
            i=open.end;continue;
        }
        i=open.end;
    }
    return {text,analysisRanges,variableRanges,reportRanges};
}
function buildParenMatch(text,from,to,maskRanges) {
    const map=new Map(), stack=[];
    for(let i=from;i<to;) {
        const ch=text[i];
        const tokenEnd=variableTokenEnd(text,i,to);
        if(tokenEnd>i) {
            // The command extractor reads the original arguments. Preserve argument strings,
            // but blank comments inside calls before matching or splitting those arguments.
            if(ch==='/' && stack.length) maskRanges.push([i,tokenEnd]);
            i=tokenEnd;continue;
        }
        if(ch==='<') {
            const open=matchOpenTagAt(text,i);
            if(open && open.end<=to) {
                if(ANALYSIS_TAGS.has(open.tag)) {
                    const close=findCloseTag(text,open.end,open.tag,{nested:true});
                    i=close && close.end<=to?close.end:to;
                    continue;
                }
                if(startsWithJson(text,open.end,to)) {
                    const close=findCloseTag(text,open.end,open.tag,{jsonStrings:true});
                    if(close && close.end<=to) {i=close.end;continue;}
                }
            }
        }
        if(ch==='(') stack.push(i);
        else if(ch===')' && stack.length) map.set(stack.pop(),i);
        i++;
    }
    return map;
}
export function innerTagBlocks(block) {
    const text=String(block || ''), open=matchOpenTagAt(text,0);
    if(!open || open.tag!=='updatevariable') return {blocks:[],commandText:text};
    const closeMatch=text.match(/<\/UpdateVariable\s*>$/i);
    const innerEnd=closeMatch?text.length-closeMatch[0].length:text.length;
    const lastCloseByTag=new Map();
    for(const m of text.slice(open.end,innerEnd).matchAll(/<\/([a-zA-Z_][\w-]*)\s*>/g)) {
        lastCloseByTag.set(m[1].toLowerCase(),open.end+m.index);
    }
    const blocks=[], maskRanges=[[0,open.end]];
    const cmdRe=/_\.(?:set|insert|assign|add|remove|delete|unset)\(/y;
    let parenMatch=null;
    for(let i=open.end;i<innerEnd;) {
        const ch=text[i];
        const tokenEnd=variableTokenEnd(text,i,innerEnd);
        if(tokenEnd>i) {
            maskRanges.push([i,tokenEnd]);i=tokenEnd;continue;
        }
        if(ch==='_' && text[i+1]==='.') {
            cmdRe.lastIndex=i;
            const m=cmdRe.exec(text);
            if(m) {
                if(!parenMatch) parenMatch=buildParenMatch(text,open.end,innerEnd,maskRanges);
                const openParen=i+m[0].length-1, closeParen=parenMatch.get(openParen);
                if(closeParen===undefined) {maskRanges.push([i,openParen+1]);i=openParen+1;continue;}
                i=closeParen+1;
                continue;
            }
        }
        if(ch==='<') {
            const tagOpen=matchOpenTagAt(text,i);
            if(tagOpen && tagOpen.end<=innerEnd) {
                const lastClose=lastCloseByTag.get(tagOpen.tag);
                if(ANALYSIS_TAGS.has(tagOpen.tag)) {
                    if(lastClose!==undefined && lastClose>=tagOpen.end) {
                        const close=findCloseTag(text,tagOpen.end,tagOpen.tag,{nested:true});
                        const end=close && close.end<=innerEnd?close.end:innerEnd;
                        maskRanges.push([i,end]);i=end;continue;
                    }
                    maskRanges.push([i,innerEnd]);i=innerEnd;continue;
                }
                if(lastClose!==undefined && lastClose>=tagOpen.end) {
                    const jsonStrings=startsWithJson(text,tagOpen.end,innerEnd);
                    const close=findCloseTag(text,tagOpen.end,tagOpen.tag,{jsonStrings});
                    if(close && close.end<=innerEnd) {
                        blocks.push({tag:tagOpen.rawTag,content:text.slice(tagOpen.end,close.start),index:i});
                        maskRanges.push([i,close.end]);i=close.end;continue;
                    }
                }
                i=tagOpen.end;continue;
            }
        }
        i++;
    }
    if(closeMatch) maskRanges.push([innerEnd,text.length]);
    maskRanges.sort((a,b)=>a[0]-b[0]);
    let commandText='', cursor=0;
    for(const [from,to] of maskRanges) {
        if(from>cursor) commandText+=text.slice(cursor,from);
        if(to>cursor) commandText+=' '.repeat(to-Math.max(cursor,from));
        cursor=Math.max(cursor,to);
    }
    if(cursor<text.length) commandText+=text.slice(cursor);
    return {blocks,commandText};
}
export function updateVariableBlocks(body) {
    const {text,variableRanges}=scanTopLevel(body,{ignoreFences:true});
    return variableRanges.filter(r=>r.closed).map(r=>text.slice(r.from,r.to));
}
export function directorReportBlocks(body) {
    const {text,variableRanges,reportRanges}=scanTopLevel(body,{ignoreFences:true});
    return reportRanges.filter(r=>r.closed && !variableRanges.some(v=>r.from>=v.from && r.from<v.to))
        .map(r=>text.slice(r.innerFrom,r.innerTo));
}
function hiddenIntervals({analysisRanges,variableRanges,reportRanges}) {
    const topReports=reportRanges.filter(r=>!variableRanges.some(v=>r.from>=v.from && r.from<v.to)).map(r=>[r.from,r.to]);
    const intervals=[...analysisRanges,...variableRanges.map(r=>[r.from,r.to]),...topReports].sort((a,b)=>a[0]-b[0]);
    const merged=[];
    for(const [from,to] of intervals) {
        if(merged.length && from<=merged[merged.length-1][1]) merged[merged.length-1][1]=Math.max(merged[merged.length-1][1],to);
        else merged.push([from,to]);
    }
    return merged;
}
function bodyFromIntervals(text, intervals, {keepImagePlaceholders, keepStatusPlaceholders}) {
    let result=text;
    for(let i=intervals.length-1;i>=0;i--) {
        const [from,to]=intervals[i];
        result=result.slice(0,from)+result.slice(to);
    }
    result=result
        .replace(/<story_director_status\b[^>]*>[\s\S]*?<\/story_director_status\s*>/gi,'')
        .replace(/<!--\s*故事导演自检[\s\S]*?-->/gi,'')
        .replace(/<(故事导演(?:自检|审查|审查说明))>[\s\S]*?<\/\1>/gi,'')
        .replace(/(\r?\n)?\[igs-img:\d+\](\r?\n)?/gi,(_all,before,after)=>before && after?'\n':'');
    if(!keepImagePlaceholders) result=result.replace(/(?:\r?\n)?<IMG>\s*\d+\s*<\/IMG>(?:\r?\n)?/gi,'');
    if(!keepStatusPlaceholders) result=result.replace(/<StatusPlaceHolderImpl\s*\/>|<StatusPlaceHolderImpl\s*>\s*<\/StatusPlaceHolderImpl\s*>/gi,'');
    return result.replace(/\r\n?/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
}

export function visibleBody(body,options={}) {
    const scan=scanTopLevel(body,{keepInstructions:options.keepInstructions,
        payloadStart:options.legacyPatchStart?LEGACY_VARIABLE_PAYLOAD_START:VARIABLE_PAYLOAD_START});
    return bodyFromIntervals(scan.text,hiddenIntervals(scan),options);
}

export function evidenceText(body,options) {
    return visibleBody(body,options).replace(/\s+/gu,' ').trim();
}
export function hasEvidence(body,quote) {
    const expected=evidenceText(quote);
    return !!expected && evidenceText(body).includes(expected);
}
function normalizeFingerprint(visible) {
    return visible.replace(/\s+/gu,' ').trim().replace(/\s*(<\/?[\p{L}_][^>]*>)\s*/gu,'$1');
}
export function fingerprintBody(body,options) {
    return normalizeFingerprint(visibleBody(body,options));
}

// 0.49.3 已认识自定义 Patch 标签，但尚未识别注释、think 和清除命令开头的载荷。
// 只为混有多个变量块的消息补这一代指纹。单个新开头已经由 legacyPatchStart 覆盖。
export function previousPatchFingerprint(body,options={}) {
    const raw=String(body || '');
    if(!ADDED_VARIABLE_BLOCK.test(raw) || !/<UpdateVariable\b[\s\S]*<UpdateVariable\b/i.test(raw)) return null;
    const previous=scanTopLevel(raw,{keepInstructions:options.keepInstructions,payloadStart:PREVIOUS_VARIABLE_PAYLOAD_START});
    const oldRanges=hiddenIntervals(previous);
    const currentRanges=hiddenIntervals(scanTopLevel(raw,{keepInstructions:options.keepInstructions}));
    // 旧指纹只有在涵盖全部现存正文时才能证明楼层身份。
    let i=0;
    for(const [from,to] of oldRanges) {
        while(i<currentRanges.length && currentRanges[i][1]<=from) i++;
        if(i===currentRanges.length || currentRanges[i][0]>from || currentRanges[i][1]<to) return null;
    }
    return normalizeFingerprint(bodyFromIntervals(previous.text,oldRanges,options));
}

/** Reconstruct only known presentation edits; never trust a claimed old hash. */
export function legacyBodyVariants(raw,limit=128,{keepImagePlaceholders=false}={}) {
    const original=legacyVisibleBody(raw), result=new Set([original]);
    const marker=keepImagePlaceholders?/(\r?\n)?\[igs-img:\d+\](\r?\n)?/i:
        /(\r?\n)?(?:\[igs-img:\d+\]|<IMG>\s*\d+\s*<\/IMG>)(\r?\n)?/i;
    let variants=[original];
    for(let n=0;n<24 && variants.some(value=>marker.test(value));n++) {
        const next=new Set();
        for(const value of variants) {
            const match=marker.exec(value);
            if(!match) {next.add(value);continue;}
            const before=match[1] || '',after=match[2] || '',left=value.slice(0,match.index),right=value.slice(match.index+match[0].length);
            for(const replacement of [before+after,before,after,'']) {
                if(next.size<64) next.add(left+replacement+right);
            }
        }
        variants=[...next];
    }
    for(const value of variants) {
        result.add(value);
        result.add(value.replace(/\n{3,}/g,'\n\n').trim());
    }
    // Old director cleanup collapsed the gaps left by a removed self-check.
    for(const value of [...result]) {
        for(const match of value.matchAll(/\n{2}(?!\n)/g)) {
            for(const count of [3,4]) {
                if(result.size>=limit) return [...result].slice(0,limit);
                result.add(value.slice(0,match.index)+'\n'.repeat(count)+value.slice(match.index+2));
            }
        }
    }
    return [...result].slice(0,limit);
}
