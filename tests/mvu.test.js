import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {initialState,clone} from '../coop/model.js';
import {mergeCoopMvu,createMvuSync,bindingCapability,mvuCharacterKeys,unwrap,detectJsonPatchTag} from '../coop/mvu.js';

function setup() {
    const state=initialState({a:{id:'a',name:'画家',mode:'coop',initialAffinity:7}});
    const store={scope:'s',generation:1,readonly:false,state},messages=[{id:'reply'}],calls=[];
    const tables={message:{stat_data:{生命:11,故事导演:{主线:{当前拍:2},Coop:{回报:{nonce:'turn'}}}}},
        chat:{stat_data:{生命:12,故事导演:{间章:{进行中:false}}}}};
    const host={scope:()=>store.scope,messages:()=>messages};
    const api={getMvuData:target=>tables[target.type],replaceMvuData:async(data,target)=>{calls.push({...target});tables[target.type]=clone(data);}};
    host.mvu=()=>api;
    const sync=createMvuSync(host,store,()=>true);
    const affinity=type=>tables[type].stat_data.故事导演.Coop.角色.画家.好感度;
    return {store,host,api,messages,tables,calls,sync,affinity};
}
test('MVU mirror replaces legacy ID keys with character names without losing confirmed progress',()=>{
    const h=setup(),data=clone(h.tables.message);
    data.stat_data.故事导演.Coop.角色={a:{名称:'画家',好感度:7}};
    assert.equal(mergeCoopMvu(data,h.store.state),true);
    assert.equal(data.stat_data.生命,11);assert.equal(data.stat_data.故事导演.主线.当前拍,2);
    assert.deepEqual(data.stat_data.故事导演.Coop.回报,{nonce:'turn'});
    assert.deepEqual(data.stat_data.故事导演.Coop.角色.画家,{名称:'画家',好感度:7,Rank:0,阶级上限:4,关系确认阶级:3,好感锁定:false,路线:'unset',管理模式:'coop'});
    assert.deepEqual(Object.keys(data.stat_data.故事导演.Coop.角色),['画家']);
    assert.equal(mergeCoopMvu(data,h.store.state),false);
    h.store.state.profiles.a.name='新称呼';mergeCoopMvu(data,h.store.state);
    assert.deepEqual(Object.keys(data.stat_data.故事导演.Coop.角色),['新称呼']);
    assert.equal(data.stat_data.故事导演.Coop.角色.新称呼.好感度,7);
    assert.equal(h.store.state.profiles.a.id,'a');
});

test('duplicate MVU names use numeric suffixes without taking another character name',()=>{
    const state=initialState(Object.fromEntries(['艾琳','艾琳','艾琳_2','医生'].map((name,i)=>
        ['p'+i,{id:'p'+i,name,mode:'coop',initialAffinity:i}]))),data={stat_data:{}};
    assert.deepEqual([...mvuCharacterKeys(state).values()],['艾琳','艾琳_3','艾琳_2','医生']);
    mergeCoopMvu(data,state);
    const roles=data.stat_data.故事导演.Coop.角色;
    assert.equal(roles.艾琳.好感度,0);assert.equal(roles.艾琳_3.好感度,1);
    assert.equal(roles.艾琳_2.好感度,2);assert.equal(roles.医生.好感度,3);
    assert.equal(mergeCoopMvu(data,state),false);
});

test('MVU names containing quotes and prototype names remain distinct own keys',()=>{
    const names=['__proto__','constructor','英妮缇雅·维赛塔','艾"琳\\'],data={stat_data:{}};
    const state=initialState(Object.fromEntries(names.map((name,i)=>['p'+i,{id:'p'+i,name}])));
    mergeCoopMvu(data,state);
    const roles=data.stat_data.故事导演.Coop.角色;
    assert.deepEqual(Object.keys(roles),names);
    for(const name of names) assert.ok(Object.hasOwn(roles,name));
    assert.equal(Object.getPrototypeOf(roles),Object.prototype);
});
test('MVU wrapped namespaces retain their wrappers and report',()=>{
    const h=setup(),data={stat_data:{故事导演:[{Coop:[{回报:{nonce:'turn'}},'Coop 说明']},'命名空间说明']}};
    mergeCoopMvu(data,h.store.state);
    assert.equal(data.stat_data.故事导演[1],'命名空间说明');
    assert.equal(data.stat_data.故事导演[0].Coop[1],'Coop 说明');
    assert.equal(data.stat_data.故事导演[0].Coop[0].角色.画家.好感度,7);
    assert.equal(data.stat_data.故事导演[0].Coop[0].回报.nonce,'turn');
});
for(const nested of [false,true]) test('MVU insertion preserves role-table wrappers and field descriptions, nested='+nested,()=>{
    const h=setup(),meta={extensible:true,template:{好感度:0}};
    const roles={$meta:meta,画家:[{好感度:[99,'好感说明'],Rank:[3,'阶级说明'],过期字段:true,$meta:{required:['好感度']}},'角色说明'],
        未管理角色:{好感度:100}};
    const wrapped=nested?[[roles,'内层角色表说明'],'角色表说明']:[roles,'角色表说明'];
    const data={stat_data:{生命:11,故事导演:{Coop:{角色:wrapped,回报:{nonce:'turn'}}}}};
    assert.equal(mergeCoopMvu(data,h.store.state),true);
    const actual=data.stat_data.故事导演.Coop.角色;
    assert.equal(actual[1],'角色表说明');
    if(nested) assert.equal(actual[0][1],'内层角色表说明');
    const table=unwrap(actual),p=unwrap(table.画家);
    assert.deepEqual(table.$meta,meta);assert.deepEqual(p.$meta,{required:['好感度']});
    assert.equal(table.画家[1],'角色说明');
    assert.deepEqual(p.好感度,[7,'好感说明']);assert.deepEqual(p.Rank,[0,'阶级说明']);
    assert.equal(p.过期字段,undefined);assert.equal(table.未管理角色,undefined);
    assert.equal(data.stat_data.生命,11);assert.equal(data.stat_data.故事导演.Coop.回报.nonce,'turn');
    assert.equal(mergeCoopMvu(data,h.store.state),false,'preserved wrappers do not cause repeated writes');
});
test('inserting the first role into an empty wrapped table retains its description',()=>{
    const h=setup(),data={stat_data:{故事导演:{Coop:{角色:[null,'角色表说明']}}}};
    mergeCoopMvu(data,h.store.state);
    assert.equal(data.stat_data.故事导演.Coop.角色[1],'角色表说明');
    assert.equal(data.stat_data.故事导演.Coop.角色[0].画家.好感度,7);
    assert.equal(mergeCoopMvu(data,h.store.state),false);
});
test('MVU character keys avoid reserved metadata without stealing an existing suffixed name',()=>{
    const state=initialState({a:{id:'a',name:'$meta',initialAffinity:7},b:{id:'b',name:'$meta_2',initialAffinity:9}});
    const data={stat_data:{故事导演:{Coop:{角色:{$meta:{extensible:true}}}}}};
    assert.deepEqual([...mvuCharacterKeys(state).values()],['$meta_3','$meta_2']);
    mergeCoopMvu(data,state);
    const table=data.stat_data.故事导演.Coop.角色;
    assert.deepEqual(table.$meta,{extensible:true});
    assert.equal(table.$meta_3.名称,'$meta');assert.equal(table.$meta_3.好感度,7);
    assert.equal(table.$meta_2.好感度,9);assert.equal(mergeCoopMvu(data,state),false);
});
test('sync writes both the concrete message snapshot and chat baseline without duplicate writes',async()=>{
    const h=setup();assert.equal(await h.sync(),true);
    assert.deepEqual(h.calls,[{type:'message',message_id:0},{type:'chat'}]);
    assert.equal(h.affinity('message'),7);assert.equal(h.affinity('chat'),7);
    assert.equal(h.tables.message.stat_data.生命,11);assert.equal(h.tables.chat.stat_data.生命,12);
    await h.sync();assert.equal(h.calls.length,2);
});
test('sync coalesces recursive notifications and publishes the latest confirmed state',async()=>{
    const h=setup(),replace=h.api.replaceMvuData;
    h.api.replaceMvuData=async(data,target)=>{
        await replace(data,target);
        assert.ok(h.calls.length<8,'MVU feedback loop did not stop');
        if(h.calls.length===1) h.store.state={...h.store.state,profiles:{a:{...h.store.state.profiles.a,affinity:9}}};
        void h.sync();
    };
    await h.sync();assert.equal(h.affinity('message'),9);assert.equal(h.affinity('chat'),9);
    assert.equal(h.calls.length,4);
});
test('read-only windows and windows without a writer lease cannot mirror or mutate live MVU data',async()=>{
    const h=setup();h.store.readonly=true;
    assert.equal(await h.sync(),false);assert.equal(h.sync.updateLive(h.tables.message),false);
    h.store.readonly=false;
    const noLease=createMvuSync(h.host,h.store,()=>false);
    assert.equal(await noLease(),false);assert.equal(noLease.updateLive(h.tables.message),false);
    assert.equal(h.calls.length,0);assert.equal(h.tables.message.stat_data.故事导演.Coop.角色,undefined);
});
for(const change of ['scope','reload','swipe']) test('old MVU sync stops its remaining writes after '+change,async()=>{
    const h=setup(),replace=h.api.replaceMvuData;let release,entered;
    const started=new Promise(resolve=>{entered=resolve;});
    h.api.replaceMvuData=async(data,target)=>{entered();await new Promise(resolve=>{release=resolve;});await replace(data,target);};
    const pending=h.sync();await started;
    if(change==='reload') h.store.generation++;
    if(change==='scope') h.store.scope='other';
    if(change==='swipe') h.messages[0].swipe_id=1;
    release();assert.equal(await pending,false);
    assert.deepEqual(h.calls,[{type:'message',message_id:0}]);
    assert.equal(h.tables.chat.stat_data.故事导演.Coop,undefined);
});
test('an MVU write failure is retryable without changing Coop progress',async()=>{
    const h=setup(),replace=h.api.replaceMvuData,before=clone(h.store.state);
    h.api.replaceMvuData=async()=>{throw new Error('MVU unavailable');};
    assert.equal(await h.sync(),false);assert.match(h.sync.error.message,/MVU unavailable/);
    assert.deepEqual(clone(h.store.state),before);
    h.api.replaceMvuData=replace;await h.sync();
    assert.equal(h.sync.error,null);assert.equal(h.affinity('message'),7);
});
test('an invalid message namespace cannot block a valid chat mirror and can be retried after repair',async()=>{
    const h=setup(),before=clone(h.store.state);
    h.tables.message.stat_data.故事导演.Coop=0;
    assert.equal(await h.sync(),false);
    assert.equal(h.sync.error.code,'INVALID_MVU_NAMESPACE');assert.match(h.sync.status,/部分同步失败/);
    assert.equal(h.affinity('chat'),7);assert.deepEqual(h.calls,[{type:'chat'}]);
    assert.equal(h.tables.message.stat_data.故事导演.Coop,0);assert.deepEqual(clone(h.store.state),before);
    h.tables.message.stat_data.故事导演.Coop={};
    assert.equal(await h.sync(),true);assert.equal(h.sync.error,null);
    assert.equal(h.affinity('message'),7);assert.equal(h.calls.length,2);
});
for(const target of ['message','chat']) for(const operation of ['read','write']) {
    test('a '+target+' '+operation+' failure leaves the other MVU mirror available',async()=>{
        const h=setup(),before=clone(h.store.state),get=h.api.getMvuData,replace=h.api.replaceMvuData;
        if(operation==='read') h.api.getMvuData=options=>{
            if(options.type===target) throw new Error('read failed');return get(options);
        };
        else h.api.replaceMvuData=async(data,options)=>{
            if(options.type===target) throw new Error('write failed');await replace(data,options);
        };
        assert.equal(await h.sync(),false);assert.match(h.sync.error.message,/failed/);
        assert.equal(h.affinity(target==='chat'?'message':'chat'),7);
        assert.deepEqual(clone(h.store.state),before);
        h.api.getMvuData=get;h.api.replaceMvuData=replace;
        assert.equal(await h.sync(),true);assert.equal(h.sync.error,null);
        assert.equal(h.affinity('message'),7);assert.equal(h.affinity('chat'),7);
    });
}
test('MVU update hooks repair a model-written total using the confirmed Coop state',()=>{
    const h=setup(),live={stat_data:{故事导演:{Coop:{角色:{a:{好感度:99}},回报:{nonce:'new'}}}}};
    assert.equal(h.sync.updateLive(live),true);
    assert.equal(live.stat_data.故事导演.Coop.角色.画家.好感度,7);
    assert.equal(live.stat_data.故事导演.Coop.回报.nonce,'new');
    assert.equal(h.sync.updateLive(live),false);
});
test('missing MVU and uninitialized tables are left intact and can sync when ready',async()=>{
    const h=setup();h.host.mvu=()=>null;
    assert.equal(await h.sync(),false);assert.equal(h.sync.error,null);
    assert.equal(bindingCapability().available,false);assert.equal(bindingCapability(h.api).available,true);
    h.host.mvu=()=>h.api;h.tables.message={other:'not initialized'};
    await h.sync();assert.deepEqual(h.tables.message,{other:'not initialized'});
    assert.equal(h.affinity('chat'),7);
    assert.equal(mergeCoopMvu({stat_data:{}},initialState()),false);
});
test('director token writes preserve the confirmed Coop mirror even with an older namespace snapshot',async()=>{
    const h=setup(),source=fs.readFileSync(new URL('../index.js',import.meta.url),'utf8');
    const start=source.indexOf('async function writeMvu(d) {');
    const end=source.indexOf('\n}\n',source.indexOf('async function writeMvuImpl(d) {',start))+2;
    const context=vm.createContext({mvu:()=>h.api,isPlainObject:value=>!!value && typeof value==='object' && !Array.isArray(value),
        NS:'故事导演',coop:{syncMvu:h.sync},console});
    vm.runInContext('let namespaceOperations=0;\n'+source.slice(start,end),context);
    await context.writeMvu({stat_data:{故事导演:{主线:{当前拍:3}}}});
    assert.equal(h.affinity('message'),7);assert.equal(h.affinity('chat'),7);
    assert.equal(h.tables.chat.stat_data.生命,12);
    assert.equal(h.tables.chat.stat_data.故事导演.主线.当前拍,3);
});
test('detectJsonPatchTag detects live inner tags and falls back through card, lorebook and regex metadata',()=>{
    const msg=(tag,payload='[{"op":"replace","path":"/a","value":1}]')=>({is_user:false,mes:`正文<UpdateVariable><Analysis>思考</Analysis><${tag}>${payload}</${tag}></UpdateVariable>`});
    assert.equal(detectJsonPatchTag(null,[msg('json_patch')]),'json_patch');
    assert.equal(detectJsonPatchTag(null,[msg('json-patch')]),'json-patch');
    assert.equal(detectJsonPatchTag(null,[msg('VarPatch')]),'VarPatch');
    assert.equal(detectJsonPatchTag(null,[msg('json_patch','[]')]),'json_patch');
    // Ignores tags mentioned inside <build> or <content>
    assert.equal(detectJsonPatchTag(null,[{is_user:false,mes:'<build><UpdateVariable><json_patch>[{"op":"replace","path":"/a","value":1}]</json_patch></UpdateVariable></build><content><UpdateVariable><json_patch>[{"op":"replace","path":"/a","value":1}]</json_patch></UpdateVariable></content>'}],[],'JSONPatch'),'JSONPatch');
    // Fallback to regex_scripts with escaped closing slash
    const ctxRegex={characterId:0,characters:[{data:{extensions:{regex_scripts:[{findRegex:'<json_patch>([\\s\\S]*?)<\\/json_patch>'}]}}}]};
    assert.equal(detectJsonPatchTag(ctxRegex,[]),'json_patch');
    // Prompt/lorebook exact casing takes precedence over lowercase regex_scripts
    const ctxMixed={characterId:0,characters:[{data:{first_mes:'<UpdateVariable><Json_Patch>[]</Json_Patch></UpdateVariable>',
        extensions:{regex_scripts:[{findRegex:'<json_patch>[\\s\\S]*?<\\/json_patch>'}]}}}]};
    assert.equal(detectJsonPatchTag(ctxMixed,[]),'Json_Patch');
    // Embedded character_book and external lorebookTexts
    const ctxBook={characterId:0,characters:[{data:{character_book:{entries:{0:{content:'输出格式：<json-patch>[]</json-patch>',disable:false}}}}}]} ;
    assert.equal(detectJsonPatchTag(ctxBook,[]),'json-patch');
    assert.equal(detectJsonPatchTag({characterId:0,characters:[{data:{extensions:{regex_scripts:[{findRegex:'<json_patch>'}]}}}] },[],['使用 <JSON_Patch> 输出']),'JSON_Patch');
    // Card text fields and default fallback
    const ctxDesc={characterId:0,characters:[{data:{post_history_instructions:'使用 <json_patch> 块'}}]};
    assert.equal(detectJsonPatchTag(ctxDesc,[]),'json_patch');
    assert.equal(detectJsonPatchTag({},[],[]),'JSONPatch');
    assert.equal(detectJsonPatchTag({},[],[],null),null);
    // Rejects malformed JSON or invalid patch objects and prefix-matching tag names (including colon/bang)
    assert.equal(detectJsonPatchTag({characterId:0,characters:[{data:{first_mes:'<json_patch-extra><json_patch:example><json_patch!>'}}]},[
        msg('example','[{"op":"add"}]'),
        msg('Example','[{"op":"replace","path":"/x"}]'),
        msg('ExampleMove','[{"op":"move","path":"/x"}]'),
        msg('ExampleTest','[{"op":"test","path":"/x","value":1}]'),
    ]),'JSONPatch');
    // Accepts valid move-only and copy-only patch arrays
    assert.equal(detectJsonPatchTag(null,[msg('json_patch','[{"op":"move","from":"/a","path":"/b"}]')]),'json_patch');
    assert.equal(detectJsonPatchTag(null,[msg('json-patch','[{"op":"copy","from":"/a","path":"/b"}]')]),'json-patch');
    // Ignores disabled regex scripts and prioritizes Tier 1 open tag over Tier 2 paired regex tag
    const ctxDisabled={characterId:0,characters:[{data:{first_mes:'使用 <Json_Patch>',extensions:{regex_scripts:[
        {disabled:true,findRegex:'<json-patch>[\\s\\S]*?<\\/json-patch>'},
        {disabled:false,findRegex:'<json_patch>[\\s\\S]*?<\\/json_patch>'}]}}}]};
    assert.equal(detectJsonPatchTag(ctxDisabled,[]),'Json_Patch');
    const ctxDisabledOnly={characterId:0,characters:[{data:{extensions:{regex_scripts:[
        {disabled:true,findRegex:'<json_patch>[\\s\\S]*?<\\/json_patch>'}]}}}]};
    assert.equal(detectJsonPatchTag(ctxDisabledOnly,[]),'JSONPatch');
    // Handles thousands of unclosed <json_patch> openings (with and without '>') in linear time
    const manyOpen='<json_patch>'.repeat(5000);
    assert.equal(detectJsonPatchTag({characterId:0,characters:[{data:{description:manyOpen}}]},[]),'json_patch');
    const t0=Date.now();
    assert.equal(detectJsonPatchTag({characterId:0,characters:[{data:{description:'<json_patch '.repeat(5000)}}]},[]),'JSONPatch');
    assert.ok(Date.now()-t0<500);
});
