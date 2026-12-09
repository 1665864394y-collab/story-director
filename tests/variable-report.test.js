import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {CoopRuntime} from '../coop/runtime.js';
import {parseReports,sourceMap,ensureMessageIds} from '../coop/messages.js';
import {visibleBody,innerTagBlocks} from '../coop/body.js';
import {clone} from '../coop/model.js';
import {reportContract,affinityContract} from '../coop/prompts.js';
import {renderContractSection,mainOf,beatsOf,currentBeat} from '../model.js';

const block=report=>'<UpdateVariable><Analysis>核对实际互动。</Analysis><JSONPatch>'+JSON.stringify([
    {op:'replace',path:'/故事导演/间章/可回主线',value:true},
    {op:'add',path:'/故事导演/Coop/回报',value:report}])+'</JSONPatch></UpdateVariable>';
const proposal=delta=>({affinity:[{characterId:'a',delta,reason:'实际支持',userEvidence:'帮你',evidence:'放松'}]});
test('JSONPatch report shares UpdateVariable with other director updates',()=>{
    const report={nonce:'current',...proposal(2)},body='她放松了。'+block(report);
    assert.deepEqual(parseReports(body),[report]);
    assert.equal(visibleBody(body),'她放松了。');
    assert.ok(body.includes('/故事导演/间章/可回主线'));
});
test('legacy MVU set syntax can submit the same variable report',()=>{
    const report={nonce:'current',...proposal(2)};
    assert.deepEqual(parseReports('她放松了。<UpdateVariable>_.set(\'故事导演.Coop.回报\', '+JSON.stringify(report)+');</UpdateVariable>'),[report]);
});
test('variable reports use the last assignment, including replacing a zero placeholder',()=>{
    const zero={nonce:'n',...proposal(0)},actual={nonce:'n',...proposal(2)};
    assert.deepEqual(parseReports(block(zero)+block(actual)),[actual]);
});
test('analysis examples, narrative tag mentions and unfinished blocks cannot report scores',()=>{
    const report={nonce:'n',...proposal(2)},payload=block(report);
    assert.deepEqual(parseReports('<build>'+payload+'</build><content>她拒绝了。</content>'),[]);
    assert.deepEqual(parseReports('<content>纸上印着 '+payload+'</content>'),[]);
    assert.deepEqual(parseReports(payload.replace('</UpdateVariable>','')),[]);
});
test('a variable opener mentioned in analysis cannot swallow the real report block',()=>{
    const report={nonce:'n',...proposal(2)};
    assert.deepEqual(parseReports('<build>结尾要有 <UpdateVariable>。</build><content>她放松了。</content>'+block(report)),[report]);
});
test('direct score writes, unrelated namespaces and remove operations are not score reports',()=>{
    for(const patch of [{op:'replace',path:'/故事导演/Coop/角色/a/好感度',value:100},
        {op:'add',path:'/其他插件/Coop/回报',value:{nonce:'n',...proposal(2)}},
        {op:'remove',path:'/故事导演/Coop/回报'}]) {
        assert.deepEqual(parseReports('<UpdateVariable><JSONPatch>'+JSON.stringify([patch])+'</JSONPatch></UpdateVariable>'),[]);
    }
});
test('report parser accepts only data and rejects prototype keys or executable expressions',()=>{
    assert.deepEqual(parseReports('<UpdateVariable>_.set(\'故事导演.Coop.回报\', (()=>{throw new Error("executed")})());</UpdateVariable>'),[]);
    assert.deepEqual(parseReports('<UpdateVariable><JSONPatch>[{"op":"add","path":"/故事导演/Coop/回报","value":{"__proto__":{},"nonce":"n"}}]</JSONPatch></UpdateVariable>'),[]);
});

test('director transport accepts complete tags only outside analysis, story, variables and code examples',()=>{
    const report={nonce:'current',event:{eventId:'event',phase:'hook'}},tag='<CoopReport>'+JSON.stringify(report)+'</CoopReport>';
    assert.deepEqual(parseReports('她放下画册。'+tag,{directorOnly:true}),[report]);
    for(const hidden of ['<build>'+tag+'</build>','<analysis>'+tag+'</analysis>','<content>'+tag+'</content>',
        '<UpdateVariable>'+tag+'</UpdateVariable>','```json\n'+tag+'\n```',tag.replace('</CoopReport>','')]) {
        assert.deepEqual(parseReports(hidden,{directorOnly:true}),[]);
    }
    assert.deepEqual(parseReports('<CoopReport>{"__proto__":{},"nonce":"n"}</CoopReport>',{directorOnly:true}),[]);
});

async function setup(t,{extra=false,initial=0,mode='affinity'}={}) {
    const messages=[],metadata={},context={extensionSettings:{mvu_settings:{更新方式:extra?'额外模型解析':'随AI输出'}}};
    const host={scope:()=> 'variable-fixture',metadata:()=>metadata,messages:()=>messages,context:()=>context,
        available:()=>true,autoAllowed:()=>false,locks:{request:async(name,options,fn)=>fn({name})},
        persist:async document=>{metadata.storyDirectorCoop=clone(document);}};
    const runtime=new CoopRuntime(host);await runtime.load();t.after(()=>runtime.dispose());
    await runtime.configure({id:'a',name:'画家',mode,initialAffinity:initial});
    async function begin(){messages.push({is_user:true,mes:'画家，我来帮你。'});await runtime.prepare();return runtime.snapshot;}
    async function send(delta,{body='她放松了。',via='inline',nonce=null}={}){
        const snapshot=await begin(),report={nonce:nonce || snapshot.nonce,...proposal(delta)};
        messages.push({is_user:false,mes:body+(via==='inline'?block(report):'')});
        const index=messages.length-1;
        if(via==='early') await runtime.receiveMvu({stat_data:{故事导演:{Coop:{回报:report}}}});
        await runtime.afterMessage(index);
        if(via==='late') await runtime.receiveMvu({stat_data:{故事导演:{Coop:{回报:report}}}});
        return {index,report};
    }
    return {runtime,host,messages,metadata,begin,send,profile:()=>runtime.state().profiles.a};
}
for(const extra of [false,true]) for(const via of ['early','late']) test('MVU variable delivery settles once, extra='+extra+', delivery='+via,async t=>{
    const h=await setup(t,{extra});const {index,report}=await h.send(2,{via});
    assert.equal(h.profile().affinity,2);assert.equal(h.profile().scoreLog.length,1);
    await h.runtime.receiveMvu({stat_data:{故事导演:{Coop:{回报:report}}}});
    await h.runtime.afterMessage(index);
    assert.equal(h.profile().affinity,2);assert.equal(h.profile().scoreLog.length,1);
});
test('inline variable output remains visible and is idempotent after MVU events and reload',async t=>{
    const h=await setup(t),{index,report}=await h.send(2);
    assert.ok(h.messages[index].mes.includes('<JSONPatch>'));
    assert.ok(!h.messages[index].mes.includes('<CoopReport>'));
    await h.runtime.receiveMvu({stat_data:{故事导演:{Coop:{回报:report}}}});
    await h.runtime.load();await h.runtime.afterMessage(index);
    assert.equal(h.profile().affinity,2);assert.equal(h.profile().scoreLog.length,1);
});
test('inline-mode MVU completion can recover a report appended after rendering even when schema drops its field',async t=>{
    const h=await setup(t),{index,report}=await h.send(2,{via:'none'});
    assert.equal(h.profile().affinity,0);
    h.messages[index].mes+=block(report);
    await h.runtime.receiveMvu({stat_data:{生命:10}});
    assert.equal(h.profile().affinity,2);
    await h.runtime.receiveMvu({stat_data:{生命:10}});assert.equal(h.profile().scoreLog.length,1);
});
test('stale nonce and missing narrative evidence do not create score operations',async t=>{
    const h=await setup(t);
    await h.send(2,{nonce:'previous-turn'});assert.equal(h.profile().affinity,0);
    await h.send(2,{body:'她拒绝了。'});assert.equal(h.profile().affinity,0);
    assert.equal(h.runtime.store.document.journal.length,0);
});
test('variable report respects the 30-point gate and locked negative changes',async t=>{
    const h=await setup(t,{initial:29,mode:'coop'});
    await h.send(5);assert.equal(h.profile().affinity,30);assert.ok(h.profile().lock);
    await h.send(-5);assert.equal(h.profile().affinity,30);
    assert.equal(h.profile().scoreLog.at(-1).reasonCode,'AFFINITY_LOCKED');
});
test('editing an earlier variable-report story preserves later independent valid points',async t=>{
    const h=await setup(t),first=await h.send(2);await h.send(3);
    assert.equal(h.profile().affinity,5);
    h.messages[first.index].mes='她拒绝了。';h.runtime.store.reconcile();
    assert.equal(h.profile().affinity,5);
    h.messages.splice(first.index-1,2);h.runtime.store.reconcile();assert.equal(h.profile().affinity,3);
});
test('variable payload cannot supply its own evidence and changing only patches preserves source version',async t=>{
    const h=await setup(t),{index}=await h.send(2,{body:'她拒绝了。'});
    assert.equal(h.profile().affinity,0);
    const id=h.messages[index].sd_coop_id,version=sourceMap(h.messages).get(id).version;
    h.messages[index].mes=h.messages[index].mes.replace('实际支持','另一种说明');
    assert.equal(sourceMap(h.messages).get(id).version,version);
});
test('round contract includes current state, nonce and both MVU output syntaxes',async t=>{
    const h=await setup(t,{initial:7});const snapshot=await h.begin(),contract=h.runtime.variableContract();
    assert.ok(contract.includes(snapshot.nonce));assert.ok(contract.includes('"affinity":7'));
    assert.ok(contract.includes('/故事导演/Coop/回报'));assert.ok(contract.includes('_.set('));
    assert.ok(!h.runtime.injection().includes(snapshot.nonce));
    h.messages.push({is_user:true,mes:'新的互动。'});assert.equal(h.runtime.variableContract(),'');
});
test('the current turn requests a standalone scene check only on the director channel',async t=>{
    const h=await setup(t,{mode:'coop'});
    const snapshot=await h.begin();
    snapshot.sceneCheckRequired=true;
    assert.equal(h.runtime.turnContext().requiresDirectorReport,false);
    snapshot.reportChannel='director';
    assert.equal(h.runtime.turnContext().requiresDirectorReport,true);
    assert.match(h.runtime.injection(),/<CoopReport>/);
    h.messages.push({is_user:true,mes:'下一轮。'});
    assert.equal(h.runtime.turnContext(),null);
    assert.doesNotMatch(h.runtime.injection(),/<CoopReport>/);
});
for(const injectContract of [false,true]) test('shared variable slot receives Coop rules even without a main beat, main contract='+injectContract,()=>{
    const profile={id:'a',name:'画家',aliases:[],mode:'coop',affinity:7,rank:0,lock:null,traits:[],boundaries:[]};
    const report=reportContract([profile],null,{nonce:'current-turn'},false),slots={};
    const source=fs.readFileSync(new URL('../index.js',import.meta.url),'utf8');
    const start=source.indexOf('function syncMainInjection() {'),end=source.indexOf('\n}\n',start)+2;
    const context=vm.createContext({settings:()=>({injectContract,injectDepth:4}),toNumber:(value,fallback)=>Number.isFinite(Number(value))?Number(value):fallback,syncInterludeWrites:()=>{},buildInjection:()=>'',
        substitute:value=>value,renderContractSection,currentMode:()=> 'main',currentBeatLine:()=>'',landingByExtraModel:()=>false,
        rootOf:()=>({}),mainOf,beatsOf,currentBeat,
        SLOT:{main:'main',threads:'threads',interludes:'interludes',contract:'contract',coop:'coop'},
        setExtensionPrompt:(name,value)=>{slots[name]=value;},extension_prompt_types:{IN_CHAT:1},extension_prompt_roles:{SYSTEM:1},
        coop:{turnContext:()=>({requiresDirectorReport:false}),variableContract:()=>report,
            injection:()=> '已确认记忆：她在文档里见到过 <CoopReport> 标签。'},panel:null,console});
    vm.runInContext(source.slice(start,end),context);context.syncMainInjection();
    assert.ok(slots.contract.includes('current-turn'));assert.ok(slots.contract.includes('/故事导演/Coop/回报'));
    assert.ok(!slots.contract.includes('不要写任何 `故事导演.*` 回报'));
    assert.match(slots.coop,/<CoopReport>/);
    assert.doesNotMatch(slots.contract,/<CoopReport>/);
    if(injectContract) assert.match(slots.contract,/不输出独立报告标签/);
});
test('empty-beat instructions route affinity updates and standalone director reports independently',()=>{
    for(const extra of [false,true]) for(const report of [false,true]) {
        const contract=renderContractSection({hasCoop:true,hasCoopDirectorReport:report,landingBy:extra?'extra':''}).join('\n');
        if(extra) {
            assert.match(contract,/好感数值由额外变量模型更新/);
            assert.match(contract,/讲故事的人不写 <UpdateVariable>/);
            assert.doesNotMatch(contract,/合并到回复末尾的 <UpdateVariable>/);
        } else assert.match(contract,/合并到回复末尾的 <UpdateVariable>/);
        assert.equal(contract.includes('<CoopReport>'),report);
        assert.equal(contract.includes('不输出独立报告标签'),!report);
    }
    const reportOnly=renderContractSection({hasCoop:false,hasCoopDirectorReport:true}).join('\n');
    assert.match(reportOnly,/<CoopReport>/);
    assert.doesNotMatch(reportOnly,/好感|不要写任何/);
});
test('parseReports accepts json_patch, json-patch and custom inner tags while keeping safety guards',()=>{
    const report={nonce:'current',...proposal(2)};
    const patches=[{op:'replace',path:'/故事导演/间章/可回主线',value:true},{op:'add',path:'/故事导演/Coop/回报',value:report}];
    for(const tag of ['json_patch','json-patch','VarPatch']) {
        const body=`她放松了。<UpdateVariable><Analysis>核对。</Analysis><${tag}>${JSON.stringify(patches)}</${tag}></UpdateVariable>`;
        assert.deepEqual(parseReports(body),[report]);
        assert.equal(visibleBody(body),'她放松了。');
        assert.deepEqual(parseReports(`<build>${body}</build><content>她拒绝了。</content>`),[]);
        assert.deepEqual(parseReports(`<content>示例 ${body}</content>`),[]);
        assert.deepEqual(parseReports(`<UpdateVariable><${tag}>[{"op":"add","path":"/故事导演/Coop/回报","value":{"__proto__":{},"nonce":"n"}}]</${tag}></UpdateVariable>`),[]);
    }
});
test('affinityContract and reportContract follow snapshot.patchTag and include fallback hint only when undetected',()=>{
    const profile={id:'a',name:'画家',aliases:[],mode:'coop',affinity:7,rank:0,rankCount:4,thresholds:[30,60,90,100],lock:null,events:{},traits:[],boundaries:[]};
    const detectedSnap={nonce:'n1',patchTag:'json_patch',roles:{a:{mvuKey:'画家'}}};
    const fallbackSnap={nonce:'n2',patchTag:null,roles:{a:{mvuKey:'画家'}}};
    const affDetected=affinityContract([profile],detectedSnap,false);
    assert.ok(affDetected.includes('<UpdateVariable>\n<json_patch>\n'));
    assert.ok(affDetected.includes('\n</json_patch>\n</UpdateVariable>'));
    assert.ok(!affDetected.includes('<JSONPatch>'));
    const affFallback=affinityContract([profile],fallbackSnap,false);
    assert.ok(affFallback.includes('<UpdateVariable>\n<JSONPatch>\n'));
    const repDetected=reportContract([profile],null,detectedSnap,false);
    assert.ok(repDetected.includes('<UpdateVariable>\n<json_patch>\n'));
    assert.ok(!repDetected.includes('严格沿用角色卡原有标签及大小写'));
    assert.ok(!repDetected.includes('<JSONPatch>'));
    const repFallback=reportContract([profile],null,fallbackSnap,false);
    assert.ok(repFallback.includes('<UpdateVariable>\n<JSONPatch>\n'));
    assert.ok(repFallback.includes('严格沿用角色卡原有标签及大小写'));
});
test('parseReports isolates code fences, ignores Analysis inside paths/commands, rejects build CoopReport, and follows intra-block order',()=>{
    const rA={nonce:'n',...proposal(1)}, rB={nonce:'n',...proposal(2)};
    const validPatch=JSON.stringify([{op:'add',path:'/故事导演/Coop/回报',value:rB}]);
    // Fenced code blocks and Analysis-injected paths are rejected
    assert.deepEqual(parseReports('```xml\n<UpdateVariable><json_patch>'+validPatch+'</json_patch></UpdateVariable>\n```'),[]);
    assert.deepEqual(parseReports('<UpdateVariable><json_patch>[{"op":"add","path":"/故事导演/Coop/<Analysis>x</Analysis>回报","value":'+JSON.stringify(rA)+'}]</json_patch></UpdateVariable>'),[]);
    assert.deepEqual(parseReports('<build><CoopReport>{"nonce":"n"}</CoopReport></build>'),[]);
    // Intra-block text order: _.set then json_patch -> rB; json_patch then _.set -> rA
    assert.deepEqual(parseReports(`<UpdateVariable>_.set('故事导演.Coop.回报', ${JSON.stringify(rA)});\n<json_patch>${validPatch}</json_patch></UpdateVariable>`),[rB]);
    assert.deepEqual(parseReports(`<UpdateVariable><json_patch>${validPatch}</json_patch>\n_.set('故事导演.Coop.回报', ${JSON.stringify(rA)});</UpdateVariable>`),[rA]);
    // Remove / null assignment clears earlier report; _.set inside <Analysis> is ignored
    assert.deepEqual(parseReports(`<UpdateVariable><json_patch>${validPatch}</json_patch><json_patch>[{"op":"remove","path":"/故事导演/Coop/回报"}]</json_patch></UpdateVariable>`),[]);
    assert.deepEqual(parseReports(`<UpdateVariable><json_patch>${validPatch}</json_patch>_.set('故事导演.Coop.回报', null);</UpdateVariable>`),[]);
    assert.deepEqual(parseReports(`<UpdateVariable><json_patch>${validPatch}</json_patch><Analysis>_.set('故事导演.Coop.回报', ${JSON.stringify(rA)});</Analysis></UpdateVariable>`),[rB]);
});
test('CoopRuntime does not award affinity when evidence only appears after a quoted closing UpdateVariable',async t=>{
    const h=await setup(t), snapshot=await h.begin();
    const report={nonce:snapshot.nonce,affinity:[{characterId:'a',delta:2,reason:'实际支持',userEvidence:'帮你',evidence:'她放松了。'}]};
    const payload=JSON.stringify([{op:'add',path:'/故事导演/Coop/回报',value:report,note:'</UpdateVariable>她放松了。'}]);
    h.messages.push({is_user:false,mes:`<content>她拒绝了。</content><UpdateVariable><json_patch>${payload}</json_patch></UpdateVariable>`});
    await h.runtime.afterMessage(h.messages.length-1);
    assert.equal(h.profile().affinity,0);
});
test('parseReports and runtime reject inner fences, ~~~ fences, nested builds, string-wrapped commands, and cleared reports with fallback CoopReport',async t=>{
    const rA={nonce:'n',...proposal(1)};
    const validPatch=JSON.stringify([{op:'add',path:'/故事导演/Coop/回报',value:rA}]);
    // Fences inside UpdateVariable (``` and ~~~) and outer ~~~ fence
    assert.deepEqual(parseReports('<UpdateVariable>\n```xml\n<JSONPatch>'+validPatch+'</JSONPatch>\n```\n</UpdateVariable>'),[]);
    assert.deepEqual(parseReports('<UpdateVariable>\n~~~\n<JSONPatch>'+validPatch+'</JSONPatch>\n~~~\n</UpdateVariable>'),[]);
    assert.deepEqual(parseReports('~~~\n<UpdateVariable><json_patch>'+validPatch+'</json_patch></UpdateVariable>\n~~~'),[]);
    // Mid-line ~~~ and same-line backticks do not close line-scoped fences; nested <build> inside UpdateVariable hides trailing commands
    assert.deepEqual(parseReports('~~~\n<UpdateVariable>[]</UpdateVariable>\nfoo~~~ <CoopReport>{"nonce":"n"}</CoopReport>\n~~~'),[]);
    assert.deepEqual(parseReports('```json ```\n<CoopReport>{"nonce":"n"}</CoopReport>\n```'),[]);
    assert.deepEqual(parseReports(`<UpdateVariable><build><build>内层</build>_.set('故事导演.Coop.回报', ${JSON.stringify(rA)});</build></UpdateVariable>`),[]);
    // Nested <build> and standalone single-quoted command string
    assert.deepEqual(parseReports('<build><build>内层</build><CoopReport>{"nonce":"n"}</CoopReport></build>'),[]);
    assert.deepEqual(parseReports(`<UpdateVariable>'_.set("故事导演.Coop.回报", ${JSON.stringify(rA)});'</UpdateVariable>`),[]);
    // Explicit remove / null clears report without falling back to legacy <CoopReport>
    assert.deepEqual(parseReports(`<UpdateVariable><json_patch>${validPatch}</json_patch><json_patch>[{"op":"remove","path":"/故事导演/Coop/回报"}]</json_patch></UpdateVariable><CoopReport>${JSON.stringify(rA)}</CoopReport>`),[]);
    assert.deepEqual(parseReports(`<UpdateVariable><json_patch>${validPatch}</json_patch>_.set('故事导演.Coop.回报', null);</UpdateVariable><CoopReport>${JSON.stringify(rA)}</CoopReport>`),[]);
    // Unclosed _.set( calls are masked out in innerTagBlocks so extractNsCommands does not rescan them
    assert.equal(innerTagBlocks('<UpdateVariable><JSONPatch>[]</JSONPatch>'+'_.set('.repeat(20)+'</UpdateVariable>').commandText.includes('_.set('),false);
    // Linear speed on thousands of unclosed inner tags and unclosed _.set( calls
    const t0=Date.now();
    assert.deepEqual(parseReports('<UpdateVariable>'+'<x>'.repeat(5000)+'</UpdateVariable>'),[]);
    assert.deepEqual(parseReports('<UpdateVariable><JSONPatch>[]</JSONPatch>'+'_.set('.repeat(5000)+'</UpdateVariable>'),[]);
    assert.ok(Date.now()-t0<500);

    // Inline runtime: cleared variable report is not resurrected by coexisting CoopReport or cached sdCoopReports
    const h=await setup(t), snap1=await h.begin();
    const r1={nonce:snap1.nonce,...proposal(2)};
    h.messages.push({is_user:false,mes:`<content>她放松了。</content><UpdateVariable><json_patch>[{"op":"add","path":"/故事导演/Coop/回报","value":${JSON.stringify(r1)}},{"op":"remove","path":"/故事导演/Coop/回报"}]</json_patch></UpdateVariable><CoopReport>${JSON.stringify(r1)}</CoopReport>`});
    await h.runtime.afterMessage(h.messages.length-1);
    assert.equal(h.profile().affinity,0);

    const h3=await setup(t), snap3=await h3.begin();
    const r3={nonce:snap3.nonce,...proposal(2)};
    h3.messages.push({is_user:false,mes:'<content>她放松了。</content><UpdateVariable><json_patch>[{"op":"remove","path":"/故事导演/Coop/回报"}]</json_patch></UpdateVariable>'});
    ensureMessageIds(h3.messages);
    const idx3=h3.messages.length-1;
    const ver3=sourceMap(h3.messages).get(h3.messages[idx3].sd_coop_id).version;
    h3.messages[idx3].extra={sdCoopSnapshot:{...snap3},sdCoopReports:{version:ver3,reports:[r3],byExtra:false,reportProducer:'inline'}};
    await h3.runtime.receive(idx3);
    assert.equal(h3.profile().affinity,0);

    // afterMessage strips only real top-level CoopReport, preserving literal <CoopReport> in patch JSON and fingerprint
    const snap2=await h.begin();
    const r2={nonce:snap2.nonce,...proposal(2)};
    const rawMsg=`<content>她放松了。</content><UpdateVariable><json_patch>[{"value":"<CoopReport>示例"}]</json_patch></UpdateVariable>真实尾巴。<CoopReport>${JSON.stringify(r2)}</CoopReport>`;
    h.messages.push({is_user:false,mes:rawMsg});
    ensureMessageIds(h.messages);
    const idx=h.messages.length-1;
    const beforeVer=sourceMap(h.messages).get(h.messages[idx].sd_coop_id).version;
    await h.runtime.afterMessage(idx);
    assert.equal(h.profile().affinity,2);
    assert.equal(h.messages[idx].mes,'<content>她放松了。</content><UpdateVariable><json_patch>[{"value":"<CoopReport>示例"}]</json_patch></UpdateVariable>真实尾巴。');
    assert.equal(sourceMap(h.messages).get(h.messages[idx].sd_coop_id).version,beforeVer);
});
