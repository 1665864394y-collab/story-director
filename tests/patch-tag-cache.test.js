import test from 'node:test';
import assert from 'node:assert/strict';
import {createCoopSystem} from '../coop/bootstrap.js';
import {setCoopMvuAuthority} from '../model.js';

function deferred() {
    let resolve;
    const promise=new Promise(done=>{resolve=done;});
    return {promise,resolve};
}

async function fixture(t) {
    const previousWindow=globalThis.window, previousDocument=globalThis.document;
    const handlers=new Map(), books=new Map(), reads=[];
    const ctx={chatId:'chat-a',characterId:0,characters:[{avatar:'Card.png',name:'Card',data:{}}],
        chat:[{is_user:true,mes:'继续。'}],chatMetadata:{},eventSource:{on:(name,fn)=>handlers.set(name,fn)}};
    const bindings={charLore:[],globalSelect:[]};
    ctx.loadWorldInfo=async name=>{
        reads.push(name);
        const entries=await books.get(name);
        return entries && {entries};
    };
    globalThis.window={SillyTavern:{getContext:()=>ctx}};
    globalThis.document={querySelectorAll:()=>[],getElementById:()=>({hidden:false})};
    const runtime=createCoopSystem({affinityAuthority:undefined,worldInfoSettings:()=>bindings,
        locks:{request:async(name,_options,fn)=>fn({name})},autoAllowed:()=>false});
    t.after(()=>{runtime.dispose();setCoopMvuAuthority(false);globalThis.window=previousWindow;globalThis.document=previousDocument;});
    await runtime.loading;
    return {runtime,ctx,card:ctx.characters[0].data,bindings,books,reads,emit:(name,...args)=>handlers.get(name)(...args)};
}

for(const field of ['first_mes','character_book','system_prompt','post_history_instructions','description','regex_scripts']) {
    test('card '+field+' takes precedence over global examples without loading global books',async t=>{
        const f=await fixture(t), pair='<json_patch>[]</json_patch>';
        if(field==='character_book') f.card.character_book={entries:[{content:pair}]};
        else if(field==='regex_scripts') f.card.extensions={regex_scripts:[{findRegex:'<json_patch>.*?<\\/json_patch>'}]};
        else f.card[field]=pair;
        f.bindings.globalSelect=['Global'];
        f.books.set('Global',[{content:'Use <JSONPatch>[]</JSONPatch>'}]);
        await f.runtime.prepare();
        assert.equal(f.runtime.snapshot.patchTag,'json_patch');
        assert.deepEqual(f.reads,[]);
    });
}

test('real send and generation callbacks share negative lookups and reload after worldbook edits',async t=>{
    const f=await fixture(t);
    f.bindings.charLore=[{name:'Card',extraBooks:['Attached']}]; // Native ST saves the avatar without its extension.
    f.ctx.chatMetadata.world_info='Chat';
    f.bindings.globalSelect=['Chat','Global'];
    f.books.set('Attached',[{content:'普通规则'}]);
    f.books.set('Chat',[]);
    f.books.set('Global',[]);
    await f.emit('message_sent');
    await f.emit('GENERATION_AFTER_COMMANDS','normal',{},false);
    assert.equal(f.runtime.snapshot.patchTag,null);
    assert.deepEqual(f.reads,['Attached','Chat','Global']);
    f.books.set('Chat',[{content:'<json-patch>[]</json-patch>'}]);
    await f.emit('worldinfo_updated','Chat');
    await f.emit('message_sent');
    assert.equal(f.runtime.snapshot.patchTag,'json-patch');
    assert.deepEqual(f.reads,['Attached','Chat','Global','Attached','Chat']);
    // Bindings can change before a notification is delivered.
    f.ctx.chatMetadata.world_info='New';
    f.books.set('New',[{content:'<JSON_Patch>[]</JSON_Patch>'}]);
    await f.runtime.prepare();
    assert.equal(f.runtime.snapshot.patchTag,'JSON_Patch');
    // A current AI reply always outranks previously cached metadata.
    f.ctx.chat.push({is_user:false,mes:'<UpdateVariable><VarPatch>[{"op":"replace","path":"/x","value":1}]</VarPatch></UpdateVariable>'},
        {is_user:true,mes:'下一轮。'});
    const before=f.reads.length;
    await f.runtime.prepare();
    assert.equal(f.runtime.snapshot.patchTag,'VarPatch');
    assert.equal(f.reads.length,before);
});

test('parallel local reads and overlapping prepare calls share one in-flight lookup',async t=>{
    const f=await fixture(t), a=deferred(), b=deferred();
    f.bindings.charLore=[{name:'Card',extraBooks:['A','B']}];
    f.books.set('A',a.promise);f.books.set('B',b.promise);
    const first=f.runtime.prepare();
    await new Promise(setImmediate);
    assert.deepEqual(f.reads,['A','B']);
    const second=f.runtime.prepare();
    await new Promise(setImmediate);
    assert.deepEqual(f.reads,['A','B']);
    b.resolve([{content:'<json_patch>[]</json_patch>'}]);
    a.resolve([{content:'<json-patch>[]</json-patch>'}]);
    await Promise.all([first,second]);
    assert.equal(f.runtime.snapshot.patchTag,'json-patch','binding order is stable across read completion order');
});

test('an edit during lookup invalidates the old result, and an unavailable book is retried',async t=>{
    const f=await fixture(t), first=deferred();
    f.bindings.globalSelect=['Global'];
    f.books.set('Global',first.promise);
    const prepare=f.runtime.prepare();
    await new Promise(setImmediate);
    f.books.set('Global',[{content:'<json_patch>[]</json_patch>'}]);
    await f.emit('worldinfo_settings_updated');
    first.resolve([{content:'<JSONPatch>[]</JSONPatch>'}]);
    await prepare;
    assert.equal(f.runtime.snapshot.patchTag,'json_patch');
    f.bindings.globalSelect=['Offline'];
    await f.runtime.prepare();
    assert.equal(f.runtime.snapshot.patchTag,null);
    f.books.set('Offline',[{content:'<json-patch>[]</json-patch>'}]);
    await f.runtime.prepare();
    assert.equal(f.runtime.snapshot.patchTag,'json-patch');
});

test('same-scope card edits and chat switches cannot reuse stale metadata',async t=>{
    const f=await fixture(t);
    f.bindings.globalSelect=['Global'];
    f.books.set('Global',[{content:'<JSONPatch>[]</JSONPatch>'}]);
    await f.runtime.prepare();
    f.card.system_prompt='<json_patch>[]</json_patch>';
    await f.runtime.prepare();
    assert.equal(f.runtime.snapshot.patchTag,'json_patch');
    delete f.card.system_prompt;
    f.ctx.chatId='chat-b';
    f.books.set('Global',[{content:'<json-patch>[]</json-patch>'}]);
    await f.emit('chat_id_changed');
    await f.runtime.prepare();
    assert.equal(f.runtime.snapshot.patchTag,'json-patch');
});
