import {clone,fail,text,hash,activeEvent,unfinishedEvent,profileOf,historySignature,rankPolicy,RANK_COUNTS,eventGate,isTerminalEvent,pendingRetry} from './model.js';
import {CoopStore} from './store.js';
import {configureRoster,removeRoster,candidates} from './roster.js';
import {appendOperation,project,readDocument} from './timeline.js';
import {validateAffinityProposal} from './affinity.js';
import {continuity,publicMemory} from './history.js';
import {ensureMessageIds,sourceMap,sourceForId,ref,references,parseReports,inspectVariableReports,stripReport,uuid,modelJson,matchesSourceVersion,matchesUserVersion} from './messages.js';
import {designMessages,renderScene,reportContract,affinityContract,directorReportContract,sceneQueueContract,archiveSystemPrompt} from './prompts.js';
import {extraModel,readMvuReport,createMvuSync,readMvuAffinity,mvuCharacterKeys,detectJsonPatchTag,cardPatchSources,metadataPatchTag} from './mvu.js';
import {affinityActivity} from './activity.js';
import {hasEvidence} from './body.js';

export class CoopRuntime {
    constructor(host) {
        this.host=host;this.store=new CoopStore(host);this.snapshot=null;this.snapshots=new Map();
        this.job=null;this.notices=[];this.currentNotice=null;this.reportedErrors=new WeakSet();this.archiveCheckTask=null;
        this.listeners=new Set();this.scene=false;this.lease=null;
        this.disposed=false;this.queue=Promise.resolve();this.lastAutoFailure=0;this.pendingMvuReports=new Map();
        this.prepareSeq=0;this.patchTagRevision=0;this.patchTagCache=null;
        this.affinityOutcomes=new Map();this.pendingCharacters=[];
        this.retryAttempts=new Set();
        this.usesMvuAffinity=host.affinityAuthority==='mvu';this.mvuLive=null;
        host.directorReports=()=>this.snapshot?.reportChannel==='director';
        if(this.usesMvuAffinity) host.projectState=state=>this.store.scope===host.scope()?
            readMvuAffinity(host,state,{live:this.mvuLive,previous:this.store.state}):state;
        host.pruneEventCaches=removed=>{
            if(removed.has(this.snapshot?.event?.id)) this.snapshot.event=null;
            for(const snapshot of this.snapshots.values()) if(removed.has(snapshot.event?.id)) snapshot.event=null;
            for(const [nonce,report] of this.pendingMvuReports) if(removed.has(report.event?.eventId)) this.pendingMvuReports.delete(nonce);
            for(const message of host.messages()) {
                if(removed.has(message.extra?.sdCoopSnapshot?.event?.id)) message.extra.sdCoopSnapshot.event=null;
                if(removed.has(message.extra?.sdCoopArchiveCheck?.eventId)) delete message.extra.sdCoopArchiveCheck;
                for(const report of message.extra?.sdCoopReports?.reports || []) if(removed.has(report?.event?.eventId)) delete report.event;
            }
        };
        this.syncMvu=createMvuSync(host,this.store,()=>!this.disposed && this.lease?.scope===this.store.scope);
        const broadcast=host.broadcast;
        host.broadcast=document=>{
            broadcast?.(document);
            this.channel?.postMessage({scope:this.store.scope,document,state:this.state()});
        };
        this.store.onChange=()=>this.changed();
    }
    onChange(fn) {this.listeners.add(fn);return ()=>this.listeners.delete(fn);}
    changed() {
        if(this.job && [this.job.createdAt?.id,this.job.sourceId].filter(Boolean)
            .some(id=>!this.host.messages().some(message=>message.sd_coop_id===id))) this.abort();
        // A redraw or reload can briefly expose an incomplete chat. Only the
        // host's explicit deletion notification may permanently prune archives.
        const scene=this.occupies();
        if(scene!==this.scene) {this.scene=scene;this.host.sceneChanged?.(scene);}
        this.host.syncPrompts?.();
        void this.syncMvu();
        for(const listener of this.listeners) listener();
    }
    notice(error) {
        const code=error.code || 'ERROR';
        if(['ALREADY_COMMITTED','WAITING_USER'].includes(code)) return;
        if(error && typeof error==='object') {
            if(this.reportedErrors.has(error)) return;
            this.reportedErrors.add(error);
        }
        const chinese={NOT_MANAGED:'已忽略未管理角色的回报',STALE_SOURCE:'这份回报所属的消息已改变，已忽略',
            STALE_POLICY:'角色管理设置已变化，旧回报已忽略',STALE_EVENT:'事件已经推进或回退，旧回报已忽略',
            INVALID_EVIDENCE:'回报缺少可核对的正文／用户回应依据，本次没有结算',
            INVALID_PLAN:'事件设计格式不完整，请重新设计',SUMMARY_MISSING:'事件摘要未完整生成，等待有效归档回报',
            CONTINUITY_CONFLICT:'新内容与已确认历史存在冲突，请核对档案或重设未演部分'};
        const status=/\b(?:response status|HTTP)\s*(\d{3})\b/i.exec(error.message || '');
        const message=chinese[code] || (code==='ERROR' && status?'模型接口请求失败（HTTP '+status[1]+'），请稍后重试。':error.message);
        const previous=this.notices[0];
        if(previous?.code===code && previous.detail===error.message) previous.at=Date.now();
        else this.notices.unshift({code,message,detail:error.message,at:Date.now()});
        this.currentNotice=this.notices[0];
        this.notices=this.notices.slice(0,25);this.changed();
    }
    dismissNotice() {this.currentNotice=null;this.reportedErrors=new WeakSet();this.changed();}
    state() {
        if(this.usesMvuAffinity && this.store.state && this.store.scope===this.host.scope()) this.host.projectState(this.store.state);
        return this.store.state;
    }
    affinityActivity(characterId) {
        if(this.usesMvuAffinity) return [];
        return affinityActivity({document:this.store.document,pending:this.store.pending,state:this.state(),
            sources:this.store.sources(),messages:this.host.messages(),outcomes:this.affinityOutcomes},characterId);
    }
    affinityOutcome(source,characterId,code) {
        if(!this.state()?.profiles[characterId]) return;
        this.affinityOutcomes.set(source.id+':'+characterId,{version:source.version,code});
        while(this.affinityOutcomes.size>200) this.affinityOutcomes.delete(this.affinityOutcomes.keys().next().value);
    }
    event() {return this.state()?activeEvent(this.state()):null;}
    occupies() {return !!this.event() || !!this.job;}
    load() {
        const task=(this.loading || Promise.resolve()).catch(()=>{}).then(()=>this.loadNow());
        this.loading=task;return task;
    }
    async loadNow() {
        this.prepareSeq++;this.invalidatePatchTag();
        this.abort();
        this.snapshot=null;this.snapshots.clear();this.pendingMvuReports.clear();this.affinityOutcomes.clear();this.pendingCharacters=[];this.retryAttempts.clear();
        this.channel?.close();this.channel=null;
        await this.releaseLease();
        try {this.store.load();} catch(error) {this.store.state=null;this.notice(error);return;}
        await this.acquireLease();
        if(this.store.confirmationMigration && !this.store.readonly) {
            try {await this.store.enqueue(()=>{});this.store.confirmationMigration=false;} catch(error) {this.notice(error);}
        }
        if(globalThis.window && typeof globalThis.BroadcastChannel==='function' && this.store.scope) {
            this.channel=new BroadcastChannel('story-director-coop:'+this.store.scope);
            this.channel.onmessage=event=>{
                const data=event.data;
                if(!this.store.readonly || data?.scope!==this.store.scope || !data.document || data.document.revision<=(this.store.document?.revision || 0)) return;
                this.store.document=readDocument(data.document,this.store.scope);
                this.store.state=clone(data.state);
                const meta=this.host.metadata();if(meta) meta.storyDirectorCoop=clone(data.document);
                this.changed();
            };
        }
        try {await this.ensureCurrentCharacters();} catch(error) {this.notice(error);}
        this.changed();
    }
    async ensureCurrentCharacters() {
        if(!this.store.document || this.store.scope!==this.host.scope() || this.store.readonly || this.disposed) return;
        this.pendingCharacters=candidates(this.host.context()).filter(candidate=>!this.store.document.roster[candidate.id]);
    }
    async enrollCard(characterId,rankCount) {
        if(!RANK_COUNTS.includes(rankCount)) fail('INVALID_RANK_SYSTEM','请选择 4、7 或 10 阶方案');
        const scope=this.store.scope,generation=this.store.generation;
        await this.store.enqueue((document,state)=>{
            if(document.roster[characterId]) fail('ALREADY_MANAGED','此角色已建档，阶级方案不可更改');
            const candidate=candidates(this.host.context()).find(item=>item.id===characterId);
            if(!candidate) fail('STALE_CHARACTER','当前角色卡或群成员已改变，请重新选择阶级');
            configureRoster(document,state,{...candidate,mode:'coop',rankCount});
        });
        if(scope!==this.store.scope || generation!==this.store.generation || scope!==this.host.scope() || this.disposed) fail('STALE_SCOPE');
        await this.ensureCurrentCharacters();
    }
    async acquireLease() {
        const scope=this.store.scope;
        if(!scope) return;
        if(this.lease?.scope===scope) return;
        const locks=this.host.locks || globalThis.navigator?.locks;
        if(!locks) {
            this.store.readonly=true;this.notice({code:'READ_ONLY',message:'当前浏览器缺少写入互斥能力，Coop 档案只读。'});return;
        }
        this.store.readonly=true;
        let release;
        const held=new Promise(resolve=>{release=resolve;});
        const acquired=new Promise(resolve=>{
            this.lockRequest=locks.request('story-director-coop:'+scope,{ifAvailable:true},async lock=>{
                if(!lock || this.store.scope!==scope || this.disposed) {resolve(false);return;}
                this.lease={scope,release};this.store.readonly=false;resolve(true);this.changed();
                await held;
            }).catch(error=>{this.notice(error);resolve(false);});
        });
        if(!await acquired) this.notice({code:'READ_ONLY',message:'另一个窗口正在维护此聊天。关闭该窗口后可点击“接管写入”。'});
    }
    releaseLease() {
        const done=this.lockRequest;
        this.lease?.release();this.lease=null;this.lockRequest=null;
        return done || Promise.resolve();
    }
    async takeover() {
        await this.host.reload?.();
        await this.acquireLease();
        await this.ensureCurrentCharacters();
    }
    abort() {const job=this.job;if(job){job.controller.abort();this.job=null;this.archiveCheckTask=null;this.changed();}}
    async configure(input) {
        const roleId=input.id;
        if(this.job?.characterId===roleId) this.abort();
        await this.store.enqueue((document,state)=>{
            const previousEvent=activeEvent(state);
            if(previousEvent?.characterId===roleId && input.mode!=='coop') {
                appendOperation(document,state,{id:uuid(),kind:'pause',characterId:roleId,
                    data:{eventId:previousEvent.id},refs:[],mode:'coop'},this.store.sources());
            }
            configureRoster(document,state,this.usesMvuAffinity?{...input,acceptCap:true}:input);
            const nextState=this.store.project(document);
            const p=nextState.profiles[roleId];
            if(!this.usesMvuAffinity && p.mode==='coop' && !p.lock && p.rank<p.rankCount && p.affinity>=p.thresholds[p.rank]) {
                appendOperation(document,nextState,{id:uuid(),kind:'activate',characterId:roleId,
                    data:{thresholds:clone(p.thresholds)},refs:[],mode:'coop'},this.store.sources());
            }
        });
    }
    async removeCharacter(characterId) {
        if(this.job?.characterId===characterId) this.abort();
        await this.store.enqueue(document=>removeRoster(document,characterId));
        await this.ensureCurrentCharacters();
        this.changed();
    }
    async configureSettings(settings) {
        const scope=this.store.scope,generation=this.store.generation;
        const result=await this.store.enqueue(document=>{
            if(settings.autoStart!==undefined) {
                if(typeof settings.autoStart!=='boolean') fail('INVALID_SETTING','自动触发事件必须选择是或否');
                document.settings.autoStart=settings.autoStart;
            }
            if(settings.eventRounds!==undefined) {
                if(![2,3].includes(settings.eventRounds)) fail('INVALID_NUMBER');
                document.settings.eventRounds=settings.eventRounds;
            }
        });
        if(settings.autoStart===false && this.store.scope===scope && this.store.generation===generation && this.job?.scope===scope && this.job.automatic && !this.job.retryOf) this.abort();
        return result;
    }
    async generate(characterId,{replanEventId=null,automatic=false,userPrompt=''}={}) {
        if(this.job || this.event()) fail('SCENE_BUSY','当前 Rank 事件尚未结束或正在生成，请先继续并完成原事件');
        const owner=unfinishedEvent(this.state());
        if(owner && (owner.id!==replanEventId || owner.characterId!==characterId)) fail('SCENE_BUSY','当前 Rank 事件尚未结束，请继续原事件；其他角色的事件正在排队');
        if(this.store.pending) fail('SAVE_PENDING','请先完成尚未确认的保存');
        const p=profileOf(this.state(),characterId);
        const retry=replanEventId?null:pendingRetry(p);
        if(automatic && !retry && this.store.document?.settings.autoStart===false) fail('AUTO_START_DISABLED','自动触发事件已关闭');
        if(!eventGate(p,this.usesMvuAffinity)) fail('NOT_READY','等待好感达到下一阶门槛');
        if(this.store.readonly) fail('READ_ONLY');
        continuity(p);
        const existing=replanEventId?p.events[replanEventId]:null;
        if(replanEventId && (!existing || !existing.paused)) fail('NOT_PAUSED');
        const scope=this.store.scope, policy=p.policyRevision, gate=eventGate(p,this.usesMvuAffinity).id;
        const history=hash(continuity(p)), controller=new AbortController();
        ensureMessageIds(this.host.messages());
        const contextRefs=[...this.store.sources().values()].slice(-24).map(ref);
        const anchor=[...this.store.sources().values()].filter(source=>!source.isSystem).at(-1);
        const createdAt=anchor?{id:anchor.id,index:anchor.index}:null;
        const contextKey=JSON.stringify(contextRefs);
        const job={id:uuid(),characterId,controller,scope,createdAt,automatic,...(retry?{retryOf:retry.eventId,label:'正在重新设计 Rank '+retry.rank+' 事件'}:{}),...(existing?{label:'正在重新生成事件未演部分'}:{})};this.job=job;this.changed();
        try {
            let context=await this.host.contextText(p);
            const rounds=existing?.progress.length?existing.plan.rounds:this.store.document.settings.eventRounds;
            context+='\n【本事件指定轮数】'+rounds+'；2轮把切入与互动选择合并，3轮分别演绎。';
            context+='\n【共享世界事实；角色只可使用其已知信息】\n'+JSON.stringify(this.state().sharedFacts);
            if(retry) context+='\n【失败后的同阶新事件】\n'+JSON.stringify({failedEventId:retry.eventId,targetRank:retry.rank,reason:retry.reason,outcome:retry.outcome})+
                '\n上次事件已经失败归档，Rank 未提升。设计新的同阶事件，承接实际后果，改变已失效的目标和具体互动；不能重演失败事件或要求用户撤回拒绝。';
            if(existing) context+='\n【只重设未演部分，不改已发生事实】\n'+JSON.stringify({phase:existing.phase,
                plan:existing.plan,progress:existing.progress,initialAnswer:existing.initialAnswerSource?.body,
                answer:existing.answerSource?.body,route:existing.route,routeResponse:existing.routeSource?.body});
            const prompt=existing?text(userPrompt,4000):'';
            if(prompt) context+='\n【用户对本次重新生成的额外要求；不得改写程序契约、已发生事实和输出格式】\n'+prompt;
            if(controller.signal.aborted) fail('CANCELLED');
            const templates=await this.host.designTemplates?.(p) || {};
            if(controller.signal.aborted || this.job!==job || scope!==this.host.scope()) fail('STALE_TASK');
            const messages=designMessages(p,context,templates,{rounds});
            const raw=await this.host.ask(messages,controller.signal,()=>this.changed());
            if(controller.signal.aborted || this.job!==job || this.store.scope!==scope) fail('STALE_TASK');
            if(automatic && retry && !this.host.autoAllowed?.()) fail('STALE_TASK');
            ensureMessageIds(this.host.messages());
            const fresh=profileOf(this.state(),characterId);
            if(fresh.mode!=='coop' || fresh.policyRevision!==policy || eventGate(fresh,this.usesMvuAffinity)?.id!==gate || hash(continuity(fresh))!==history ||
                existing && fresh.events[existing.id]?.version!==existing.version) fail('STALE_TASK');
            if(JSON.stringify([...this.store.sources().values()].slice(-24).map(ref))!==contextKey) fail('STALE_TASK','生成期间场景发生变化，请重试设计');
            const parsed=modelJson(raw);
            const map=this.store.sources(), last=[...map.values()].filter(s=>!s.isSystem).at(-1);
            const refs=last?references(last):[];
            await this.store.operation(existing?'replan':'plan',characterId,
                {eventId:existing?.id || 'event-'+uuid(),gateId:gate,plan:parsed,historySignature:historySignature(fresh),
                    ...(existing?{scenePolicy:'current-v1'}:{}),
                    ...(!existing && createdAt?{createdAt}:{}),...(retry?{retryOf:retry.eventId}:{}),...(automatic && !retry?{automatic:true}:{})},refs);
        } catch(error) {
            if(automatic && controller.signal.aborted) error=Object.assign(new Error('自动设计已取消'),{code:'CANCELLED'});
            if(error instanceof SyntaxError) error=Object.assign(new Error('事件设计返回格式不完整，请重试'),{code:'INVALID_PLAN'});
            if(!['CANCELLED','STALE_TASK','AUTO_START_DISABLED'].includes(error.code)) this.notice(error);throw error;
        }
        finally {if(this.job===job){this.job=null;this.changed();}}
    }
    async regenerate(characterId,eventId,{userPrompt=''}={}) {
        const event=this.event();
        if(this.job || !event || event.characterId!==characterId || event.id!==eventId) fail('NOT_ACTIVE','只能重新生成当前正在演出的事件');
        await this.pause(characterId,eventId);
        try {
            await this.generate(characterId,{replanEventId:eventId,userPrompt});
            await this.resume(characterId,eventId);
        } catch(error) {
            const current=this.state()?.profiles[characterId]?.events[eventId];
            if(current?.paused) try {await this.resume(characterId,eventId);} catch {}
            throw error;
        }
    }
    async pause(characterId,eventId) {
        this.abort();return this.store.operation('pause',characterId,{eventId});
    }
    async resume(characterId,eventId) {
        return this.store.operation('resume',characterId,{eventId});
    }
    async route(route) {
        const e=this.event();
        if(!e?.answerSource) fail('WAITING_USER');
        return this.store.operation('route',e.characterId,{eventId:e.id,route},[ref(e.answerSource)]);
    }
    async editSummary(characterId,eventId,summary) {
        const p=profileOf(this.state(),characterId), h=p.history.find(item=>item.eventId===eventId);
        summary=text(summary,1200);
        if(!h || p.mode!=='coop' || summary.length<20) fail('INVALID_SUMMARY','摘要至少需要20字，且必须属于已管理的有效历阶记录');
        this.abort();
        return this.store.enqueue((document,state)=>{
            const event=activeEvent(state);
            if(event?.characterId===characterId) appendOperation(document,state,{id:uuid(),kind:'pause',characterId,
                data:{eventId:event.id},refs:[],mode:'coop'},this.store.sources());
            document.summaryEdits=document.summaryEdits || {};
            document.summaryEdits[eventId]={summary,version:h.summaryVersion+1,sourceVersion:h.source.version,reviewedAt:Date.now()};
        });
    }
    /** 成功核对使用当前收束正文；失败核对可读取任意阶段同一事件的最新回应。 */
    archiveSource(event=this.event(),{force=false}={}) {
        if(!event) return null;
        const sources=[...this.store.sources().values()];
        const user=force?sources.findLast(s=>s.isUser && !s.isSystem):event.answerSource;
        if(!user) return null;
        return sources.filter(s=>!s.isUser && !s.isSystem && s.userId===user.id && s.index>user.index &&
            this.host.messages()[s.index]?.extra?.sdCoopSnapshot?.event?.id===event.id &&
            (force || this.host.messages()[s.index]?.extra?.sdCoopSnapshot?.event?.phase==='resolution' &&
                this.host.messages()[s.index]?.extra?.sdCoopSnapshot?.event?.version===event.version)).at(-1);
    }
    /**
     * @param {{automatic?: boolean, force?: boolean}} [options]
     *   force 保留旧调用参数，但现在只核对失败；不会跳过成功条件替未达标事件升阶。
     */
    async recoverArchive({automatic=false,force=false}={}) {
        await this.host.refreshPrompts?.();
        const event=this.event();
        if(this.store.pending) fail('SAVE_PENDING','请先完成尚未确认的保存');
        if(this.store.readonly) fail('READ_ONLY','当前窗口只读，不能补齐归档');
        if(this.disposed || this.store.scope!==this.host.scope()) fail('STALE_TASK');
        if(!event || !force && event.phase!=='resolution' || this.job) fail('NOT_READY','请先产生当前事件的正文，再核对归档');
        const p=profileOf(this.state(),event.characterId),source=this.archiveSource(event,{force});
        if(!source) fail('INVALID_SOURCE',force?'尚无当前事件对应的最新正文，请先继续一次对话':'尚无用户回应后的收束正文，请继续当前事件');
        const version=event.version,scope=this.store.scope,generation=this.store.generation,controller=new AbortController();
        const job={id:uuid(),characterId:p.id,controller,scope,label:force?'核对事件是否失败':automatic?'自动核对事件收束与归档':'补齐事件归档',createdAt:event.createdAt,sourceId:source.id};this.job=job;this.changed();
        let failed=false;
        try {
            const responses=[...(event.answerSources || []),event.initialAnswerSource,event.answerSource,
                {id:source.userId,version:source.userVersion,body:source.userBody}].filter(Boolean);
            const userResponses=[...new Map(responses.map(s=>[s.id+':'+s.version,{id:s.id,body:s.body}])).values()];
            const messages=[{role:'system',content:archiveSystemPrompt({force})},{role:'user',content:JSON.stringify({targetRank:event.targetRank,phase:event.phase,goal:event.plan.goal,
                resolutionCondition:event.plan.resolution,currentConflict:event.plan.conflict,
                route:event.route,question:event.plan.question,initialUserResponse:event.initialAnswerSource?.body,userResponse:source.userBody || event.answerSource?.body,userResponses,
                routeResponse:event.routeSource?.body,currentReply:source.body,
                ...(force?{closureMode:'failure',note:'核对原定事件是否已无法完成；确实失败则如实归档且不升阶，仍可完成则继续，不得把普通未完成判成失败'}:{}),
                earlierActs:event.progress.map(v=>({phase:v.phase,evidence:v.evidence})),history:continuity(p)})}];
            const raw=await this.host.ask(messages,controller.signal);
            const currentSource=this.store.sources().get(source.id);
            if(controller.signal.aborted || this.job!==job || this.store.scope!==scope || this.host.scope()!==scope ||
                this.store.generation!==generation || this.store.readonly || this.disposed || this.event()?.id!==event.id ||
                this.event()?.version!==version || this.archiveSource(this.event(),{force})?.id!==source.id ||
                !matchesSourceVersion(currentSource,source.version) || !matchesUserVersion(currentSource,source.userVersion)) fail('STALE_TASK');
            const result=modelJson(raw);
            if(automatic && result.failed!==true && result.ready===false && result.routeConflict!==true) return false;
            if(force && result.failed!==true || result.failed!==true && result.ready!==true && result.routeConflict!==true) {
                fail('NOT_COMPLETE',text(result.reason,400) || (force?'尚未确认本事件已无法完成，请继续当前事件':'当前正文尚未达到收束条件'));
            }
            const kind=result.failed===true?'failed':result.routeConflict===true?'route':'completed';
            await this.store.operation('beat',p.id,{eventId:event.id,characterId:p.id,eventVersion:version,requireSceneClosure:true,
                phase:event.phase,source,evidence:result.evidence,completion:result.completion,failed:result.failed,failure:result.failure,
                routeConflict:result.routeConflict,userEvidence:result.userEvidence},references(source),
                'archive:'+event.id+':'+version+':'+kind+':'+source.id+':'+source.version);
            failed=result.failed===true;
        } catch(error) {if(!['CANCELLED','STALE_TASK','STALE_SCOPE'].includes(error.code)) this.notice(error);throw error;}
        finally {if(this.job===job){this.job=null;this.changed();}}
        if(failed) await this.retryFailed({manual:!automatic,characterId:p.id});
        return true;
    }
    maybeAutoArchive() {
        if(this.archiveCheckTask) return this.archiveCheckTask;
        if(!this.store.document || this.store.readonly || this.store.pending || this.disposed || this.job ||
            this.store.scope!==this.host.scope() || !this.host.autoAllowed?.()) return Promise.resolve();
        const event=this.event();
        if(!event) return Promise.resolve();
        const source=this.archiveSource(event,{force:event.phase!=='resolution'}),message=this.host.messages().at(-1);
        if(!source || source.index!==this.host.messages().length-1 || !source.body.trim()) return Promise.resolve();
        const extra=message.extra,snapshot=extra?.sdCoopSnapshot;
        // 旧轮次等 MVU 回填；新轮次由正文直接回报，不必等待额外变量模型。
        if(snapshot?.reportChannel!=='director' && (this.usesMvuAffinity || snapshot?.byExtra) && !matchesSourceVersion(source,extra.sdCoopMvuVersion)) return Promise.resolve();
        const saved=extra.sdCoopReports;
        const reportedFailure=matchesSourceVersion(source,saved?.version) && Array.isArray(saved.reports) && saved.reports.some(r=>r.nonce===snapshot.nonce &&
            r.event?.eventId===event.id && r.event.eventVersion===event.version && r.event.failed===true);
        if(event.phase!=='resolution' && !reportedFailure) return Promise.resolve();
        if(matchesSourceVersion(source,saved?.version) && Array.isArray(saved.reports) && saved.reports.some(r=>r.nonce===snapshot.nonce &&
            r.event?.eventId===event.id && r.event.eventVersion===event.version && r.event.phase==='resolution' &&
            r.event.ready===false && r.event.routeConflict!==true && r.event.failed!==true)) return Promise.resolve();
        const attempt={eventId:event.id,eventVersion:event.version,sourceVersion:source.version,userVersion:source.userVersion};
        if(JSON.stringify(extra.sdCoopArchiveCheck)===JSON.stringify(attempt)) return Promise.resolve();
        extra.sdCoopArchiveCheck=attempt;
        const task=this.recoverArchive({automatic:true,force:reportedFailure}).catch(()=>{}).finally(()=>{
            if(this.archiveCheckTask===task) this.archiveCheckTask=null;
        });
        this.archiveCheckTask=task;
        return task;
    }
    invalidatePatchTag() {
        this.patchTagRevision++;
        this.patchTagCache=null;
    }
    metadataPatchTag(ctx) {
        const books=this.host.lorebookNames?.(), card=cardPatchSources(ctx);
        // Compare source strings by value without serializing the contents of a large card every turn.
        const inputs=[this.store.scope,JSON.stringify(books),...card.greetings,null,...card.instructions,null,...card.regex];
        const cached=this.patchTagCache;
        if(cached && inputs.length===cached.inputs.length && inputs.every((value,i)=>value===cached.inputs[i])) return cached.task;
        const entry={inputs};
        this.patchTagCache=entry;
        entry.task=(async()=>{
            let complete=true;
            const read=async names=>{
                if(names?.length===0 || !this.host.lorebookTexts) return [];
                try { return await this.host.lorebookTexts(names,()=>{complete=false;}) || []; }
                catch {complete=false;return [];}
            };
            const local=await read(books?.local);
            let tag=metadataPatchTag(card,local);
            if(!tag && books?.global?.length && this.patchTagCache===entry) {
                tag=detectJsonPatchTag(null,[],await read(books.global),null);
            }
            // On a failed read use the available evidence for this turn and retry next time.
            if(!complete && this.patchTagCache===entry) this.patchTagCache=null;
            return tag;
        })();
        return entry.task;
    }
    async prepare() {
        if(!this.store.document || this.store.scope!==this.host.scope() || this.store.readonly) return;
        const generation=this.store.generation,scope=this.store.scope,seq=++this.prepareSeq;
        const sameChat=()=>seq===this.prepareSeq && generation===this.store.generation && scope===this.store.scope && scope===this.host.scope() && !this.store.readonly && !this.disposed;
        try {await this.host.refreshPrompts?.();await this.ensureCurrentCharacters();} catch(error) {this.notice(error);}
        if(!sameChat()) return;
        ensureMessageIds(this.host.messages());
        this.store.reconcile();
        const sources=this.store.sources(), user=[...sources.values()].filter(s=>s.isUser).at(-1);
        if(!user) {this.snapshot=null;this.changed();return;}
        const e=this.event();
        if(e && ['waiting_user','waiting_route','resolution'].includes(e.phase) &&
            user.index>e.questionSource.index && (e.answerSource?.id!==user.id || e.answerSource?.version!==user.version)) {
            try {
                await this.store.operation('answer',e.characterId,{eventId:e.id,source:user},[ref(user),ref(e.questionSource)],
                    'answer:'+e.id+':'+user.id+':'+user.version);
            } catch(error) {if(error.code!=='ALREADY_COMMITTED') throw error;}
        }
        if(!sameChat()) return;
        const roster=Object.values(this.state().profiles);
        const profiles=roster.filter(p=>p.mode!=='off' && (this.host.available(p,roster) || p.id===this.event()?.characterId));
        const byExtra=extraModel(this.host.context());
        let patchTag, revision;
        do {
            revision=this.patchTagRevision;
            patchTag=detectJsonPatchTag(null,this.host.messages(),[],null);
            if(!patchTag) patchTag=await this.metadataPatchTag(this.host.context());
            if(!sameChat()) return;
        } while(revision!==this.patchTagRevision);
        const snapshot={nonce:'turn-'+uuid(),scope:this.store.scope,userId:user.id,userVersion:user.version,
            byExtra,reportProducer:byExtra?'external':'inline',reportChannel:'mvu',completionPolicy:'scene-closed-v1',
            patchTag:patchTag || null,roles:{},event:null};
        if(this.usesMvuAffinity) Object.assign(snapshot,{affinityAuthority:'mvu',reportProducer:'director',reportChannel:'director'});
        const mvuKeys=this.usesMvuAffinity?mvuCharacterKeys(this.state()):null;
        profiles.forEach(p=>{snapshot.roles[p.id]={policyRevision:p.policyRevision,locked:!!p.lock,
            rankCount:p.rankCount,thresholds:clone(p.thresholds),...(mvuKeys?{mvuKey:mvuKeys.get(p.id)}:{})};});
        const current=this.event();
        if(current) snapshot.event={id:current.id,characterId:current.characterId,version:current.version,phase:current.phase};
        snapshot.sceneCheckRequired=this.store.document.settings.autoStart!==false && !current && !unfinishedEvent(this.state()) && roster.some(p=>p.history.length) && profiles.some(p=>
            eventGate(p,this.usesMvuAffinity));
        const latestUser=[...this.store.sources().values()].filter(s=>s.isUser).at(-1);
        if(!sameChat() || latestUser?.id!==user.id || latestUser?.version!==user.version) return;
        this.snapshot=snapshot;this.snapshots.set(snapshot.nonce,snapshot);
        while(this.snapshots.size>80) this.snapshots.delete(this.snapshots.keys().next().value);
        this.changed();
    }
    injection(turn=this.turnContext()) {
        if(!this.state()) return '';
        const event=this.event(), parts=[];
        if(event) {
            const user=[...this.store.sources().values()].filter(s=>s.isUser).at(-1);
            const held=event.playedUsers.includes(user?.id) && !['waiting_user','waiting_route'].includes(event.phase);
            parts.push(held?'【Coop 等待新的用户互动】本次用户互动已推进过一幕，只接住当前余温，不演下一幕，不代替用户回应。':
                renderScene(this.state().profiles[event.characterId],event));
        }
        if(turn?.requiresDirectorReport) {
            parts.push(turn.event?directorReportContract(turn.event,this.snapshot):sceneQueueContract(this.snapshot));
        }
        const roster=Object.values(this.state().profiles);
        const profiles=roster.filter(p=>p.mode!=='off' && (this.host.available(p,roster) || p.id===event?.characterId));
        const memories=profiles.map(publicMemory).filter(Boolean);
        if(memories.length) parts.push('【Coop 已确认记忆；仅在场景相关时自然体现】\n'+memories.join('\n'));
        return parts.filter(Boolean).join('\n\n');
    }
    turnContext() {
        if(!this.state() || this.store.readonly || this.snapshot?.scope!==this.store.scope || this.store.scope!==this.host.scope()) return null;
        const latestUser=this.host.messages().findLast(message=>message?.is_user && !message.is_system);
        if(latestUser?.sd_coop_id!==this.snapshot.userId) return null;
        const event=this.event(), user=[...this.store.sources().values()].filter(s=>s.isUser).at(-1);
        if(this.snapshot.userId!==user?.id || !matchesUserVersion(user,this.snapshot.userVersion)) return null;
        const held=event && event.playedUsers.includes(user?.id) && !['waiting_user','waiting_route'].includes(event.phase);
        const profiles=Object.values(this.state().profiles).filter(p=>p.mode!=='off' && this.snapshot.roles[p.id] && (!this.usesMvuAffinity || p.mvuReady));
        const validEvent=!held && event?.id===this.snapshot.event?.id && event?.version===this.snapshot.event?.version?event:null;
        const requiresDirectorReport=this.snapshot.reportChannel==='director' && Boolean(validEvent || this.snapshot.sceneCheckRequired);
        return {profiles,event:validEvent,requiresDirectorReport};
    }
    variableContract(turn=this.turnContext()) {
        if(!turn) return '';
        return this.snapshot.reportChannel==='director'?affinityContract(turn.profiles,this.snapshot,this.snapshot.byExtra):
            reportContract(turn.profiles,turn.event,this.snapshot,this.snapshot.byExtra);
    }
    async receive(messageIndex,external=null) {
        if(!this.store.document || this.store.readonly || this.store.scope!==this.host.scope()) return;
        ensureMessageIds(this.host.messages());
        const message=this.host.messages()[messageIndex];
        if(!message || message.is_user || message.is_system) return;
        const source=sourceForId(this.host.messages(),messageIndex);
        if(!source?.userId) return;
        const direct=parseReports(message.mes,{directorOnly:true});
        const varInfo=external?{reports:[],cleared:false,saw:false}:inspectVariableReports(message.mes);
        const inline=external?[]:varInfo.reports.length?varInfo.reports:varInfo.cleared?[]:direct;
        const hasSame=(list,item)=>list.some(entry=>entry===item || JSON.stringify(entry)===JSON.stringify(item));
        const reports=external?[external]:[...direct,...inline.filter(r=>!hasSame(direct,r))];
        const saved=message.extra?.sdCoopReports;
        const suppressSaved=varInfo.cleared && saved?.reportProducer!=='director' && !saved?.byExtra;
        const parsed=reports.length?reports:(!suppressSaved && matchesSourceVersion(source,saved?.version)?saved.reports:[]);
        const viaExternal=!!external || !reports.length && !!saved?.byExtra,accepted=[];
        let rendered=false;
        for(const report of parsed) {
            const snapshot=this.snapshots.get(report.nonce) || message.extra?.sdCoopSnapshot;
            if(!snapshot || snapshot.nonce!==report.nonce || snapshot.scope!==this.store.scope ||
                snapshot.userId!==source.userId || !matchesUserVersion(source,snapshot.userVersion)) {
                for(const p of (Array.isArray(report.affinity)?report.affinity:[]).slice(0,20)) this.affinityOutcome(source,p.characterId,'INVALID_REQUEST');
                continue;
            }
            const producer=snapshot.reportProducer || (snapshot.byExtra?'external':'inline');
            if(producer==='director' && (viaExternal || reports.length && !hasSame(direct,report))) continue;
            if(producer==='inline' && !viaExternal && reports.length && !hasSame(inline,report)) continue;
            if(producer==='external' && !viaExternal) continue;
            if(!snapshot.reportProducer && snapshot.reportChannel!=='mvu' && viaExternal!==!!snapshot.byExtra) continue;
            snapshot.messageId=source.id;snapshot.messageVersion=source.version;
            message.extra=message.extra || {};message.extra.sdCoopSnapshot=clone(snapshot);
            if(snapshot.sceneCheckRequired && !snapshot.event && report.sceneClearance) {
                const scene=report.sceneClearance;
                message.extra.sdCoopSceneClearance={version:source.version,userVersion:source.userVersion,scope:this.store.scope,
                    clear:scene.closed===true && scene.awaitingUser===false && Array.isArray(scene.blockingConflicts) &&
                        !scene.blockingConflicts.length && hasEvidence(source.body,text(scene.evidence))};
            }
            if(reports.length) {
                accepted.push(report);
                message.extra.sdCoopReports={version:source.version,reports:[...accepted],byExtra:viaExternal,reportProducer:producer};
                if(!external && !rendered) {
                    rendered=true;message.mes=stripReport(message.mes);this.host.renderMessage?.(messageIndex);
                }
            }
            for(const proposal of (this.usesMvuAffinity?[]:Array.isArray(report.affinity)?report.affinity:[]).slice(0,20)) {
                try {
                    const p=this.state().profiles[proposal.characterId];
                    const data=validateAffinityProposal(proposal,p,source,snapshot.roles[proposal.characterId]);
                    if(p.scoreLog.some(log=>log.interactionId!==source.userId && (log.source.userIndex ?? -1)>source.userIndex)) {
                        fail('STALE_SOURCE','更晚的互动已经结算，这份过期计分未采用');
                    }
                    await this.store.operation('affinity',p.id,data,references(source),'score:'+p.id+':'+source.userId+':'+source.id+':'+source.version);
                } catch(error) {this.affinityOutcome(source,proposal.characterId,error.code || 'INVALID_EVIDENCE');this.notice(error);}
            }
            if(report.event && snapshot.event) {
                const rejectionKey=JSON.stringify({nonce:report.nonce,event:report.event});
                const rejected=message.extra.sdCoopEventRejections;
                const sameSource=Array.isArray(rejected?.reports) && matchesSourceVersion(source,rejected.version) && matchesUserVersion(source,rejected.userVersion);
                if(sameSource && rejected.reports.includes(rejectionKey)) continue;
                try {
                    const r=report.event, p=this.state().profiles[r.characterId], expected=snapshot.event;
                    if(isTerminalEvent(p?.events[r.eventId])) continue;
                    if(!p || p.mode!=='coop' || snapshot.roles[p.id]?.policyRevision!==p.policyRevision) fail('NOT_MANAGED');
                    if(r.eventId!==expected.id || r.characterId!==expected.characterId || r.eventVersion!==expected.version || r.phase!==expected.phase) fail('STALE_EVENT');
                    // 早期阶段的新回应不一定改变事件版本；旧轮次迟到的失败不能覆盖之后的反悔或新正文。
                    if(r.failed===true && this.archiveSource(this.event(),{force:true})?.id!==source.id) fail('STALE_SOURCE');
                    if(r.ready===false && r.routeConflict!==true && r.failed!==true) continue;
                    await this.store.operation('beat',p.id,{...r,source,requireSceneClosure:r.phase==='resolution' && r.routeConflict!==true},references(source),
                        'beat:'+r.eventId+':'+r.eventVersion+':'+r.phase+':'+(r.failed===true?'failed':r.routeConflict===true?'route':'progress')+':'+source.id+':'+source.version);
                } catch(error) {
                    // 已拒绝的旧回报不会因 MVU 保留该变量而反复重放；修正报告或正文后仍可重试。
                    // 保存失败保留待保存操作，不能把它缓存成永久拒绝。
                    if(!this.store.pending && !this.store.error && error.code!=='ALREADY_COMMITTED') {
                        const cache=sameSource?rejected:{version:source.version,userVersion:source.userVersion,reports:[]};
                        cache.reports=[...new Set([...cache.reports,rejectionKey])].slice(-20);
                        message.extra.sdCoopEventRejections=cache;
                    }
                    this.notice(error);
                }
            }
        }
        this.store.reconcile();
    }
    async receiveMvu(variables) {
        if(!this.store.document || this.store.scope!==this.host.scope()) return;
        ensureMessageIds(this.host.messages());
        const latest=this.host.messages().length-1,message=this.host.messages()[latest];
        const source=sourceForId(this.host.messages(),latest);
        if(source && !source.isUser && !source.isSystem) {
            message.extra=message.extra || {};message.extra.sdCoopMvuVersion=source.version;
        }
        if(this.usesMvuAffinity) {
            // MVU 更新结束时先限制超出的好感；事件回调中的变量会继续用于本楼层保存。
            this.syncMvu.capLive(variables);
            // 事件先按请求快照归档，再读取这一轮 MVU 更新后的数值；不再结算 affinity 回报。
            this.mvuLive=null;
            try {await this.receiveMvuReport(variables);this.mvuLive=variables;this.store.reconcile();}
            finally {this.mvuLive=null;}
        } else await this.receiveMvuReport(variables);
        await this.retryFailed();
        void this.maybeAutoArchive();
    }
    async receiveMvuReport(variables) {
        const latest=this.host.messages().length-1, message=this.host.messages()[latest];
        if(message && !message.is_user && !message.is_system && (parseReports(message.mes,{directorOnly:true}).length || parseReports(message.mes).length)) await this.receive(latest);
        const report=readMvuReport(variables);
        if(!report) return;
        const snapshot=this.snapshots.get(report.nonce);
        const index=this.host.messages().findIndex(m=>(snapshot?.messageId && m.sd_coop_id===snapshot.messageId) ||
            m.extra?.sdCoopSnapshot?.nonce===report.nonce);
        if(index<0) {this.pendingMvuReports.set(report.nonce,clone(report));return;}
        if(index>=0) await this.receive(index,report);
    }
    async afterMessage(index) {
        let assigned=null;
        if(this.host.messages()[index] && !this.host.messages()[index].is_user) {
            ensureMessageIds(this.host.messages());
            const source=sourceForId(this.host.messages(),index);
            const message=this.host.messages()[index], saved=message.extra?.sdCoopReports;
            const nonce=(parseReports(message.mes,{directorOnly:true})[0] || parseReports(message.mes)[0])?.nonce;
            const inlineSnapshot=nonce && this.snapshots.get(nonce);
            const persisted=message.extra?.sdCoopSnapshot;
            const reusable=persisted?.scope===this.store.scope && persisted.userId===source?.userId && matchesUserVersion(source,persisted.userVersion) &&
                (matchesSourceVersion(source,persisted.messageVersion) || matchesSourceVersion(source,saved?.version));
            assigned=(inlineSnapshot && (inlineSnapshot.reportProducer==='director' || !inlineSnapshot.byExtra && inlineSnapshot.reportProducer!=='external')?inlineSnapshot:null) || (reusable?persisted:null) ||
                [...this.snapshots.values()].findLast(s=>s.userId===source?.userId && (!s.messageId || s.messageId===source.id));
            if(assigned && source?.userId===assigned.userId) {
                message.extra=message.extra || {};
                assigned.messageId=source.id;assigned.messageVersion=source.version;
                message.extra.sdCoopSnapshot=clone(assigned);
                for(const characterId of Object.keys(assigned.roles)) {
                    const key=source.id+':'+characterId;
                    if(!this.affinityOutcomes.has(key)) this.affinityOutcome(source,characterId,assigned.byExtra?'WAITING_MVU':'NO_REPORT');
                }
            }
        }
        await this.receive(index);
        const pending=this.pendingMvuReports.get(assigned?.nonce);
        if(pending) {this.pendingMvuReports.delete(assigned.nonce);await this.receive(index,pending);}
        await this.maybeAuto();
        void this.maybeAutoArchive();
    }
    /** 失败重试属于当前阶的后续处理；只在归档保存成功后生成一次新设计。 */
    async retryFailed({manual=false,characterId=null}={}) {
        if(!this.store.document || this.store.readonly || this.store.pending || this.disposed || this.job ||
            this.store.scope!==this.host.scope() || this.event() || unfinishedEvent(this.state())) return false;
        if(!manual && (!this.host.autoAllowed?.() || Date.now()-this.lastAutoFailure<60000)) return false;
        const profiles=Object.values(this.state().profiles).filter(p=>(!characterId || p.id===characterId) &&
            eventGate(p,this.usesMvuAffinity) && pendingRetry(p)).sort((a,b)=>pendingRetry(a).source.index-pendingRetry(b).source.index);
        const profile=profiles[0];
        if(!profile) return false;
        const failure=pendingRetry(profile),user=[...this.store.sources().values()].findLast(s=>s.isUser && !s.isSystem);
        const key=failure.eventId+':'+user?.id+':'+user?.version;
        if(!manual && this.retryAttempts.has(key)) return false;
        this.retryAttempts.add(key);
        while(this.retryAttempts.size>100) this.retryAttempts.delete(this.retryAttempts.values().next().value);
        try {await this.generate(profile.id,{automatic:!manual});return true;}
        catch(error) {
            if(!['CANCELLED','STALE_TASK','AUTO_START_DISABLED'].includes(error.code)) this.lastAutoFailure=Date.now();
            if(manual) throw error;
            return false;
        }
    }
    async maybeAuto() {
        if(await this.retryFailed()) return;
        if(this.state() && Object.values(this.state().profiles).some(p=>p.mode==='coop' && pendingRetry(p))) return;
        if(!this.store.document || this.store.document.settings.autoStart===false || this.store.readonly || this.store.pending || this.archiveCheckTask || this.occupies() || unfinishedEvent(this.state()) || !this.host.autoAllowed?.() ||
            Date.now()-this.lastAutoFailure<60000) return;
        const latestUser=[...this.store.sources().values()].filter(source=>source.isUser && !source.isSystem).at(-1);
        const closedAt=Math.max(-1,...Object.values(this.state().profiles).flatMap(profile=>profile.history).map(history=>history.source.index));
        if(closedAt>=0 && (!latestUser || latestUser.index<=closedAt)) return;
        if(closedAt>=0) {
            const latest=this.host.messages().at(-1),source=sourceForId(this.host.messages(),this.host.messages().length-1);
            const clearance=latest?.extra?.sdCoopSceneClearance;
            if(!source || source.isUser || source.isSystem || clearance?.scope!==this.store.scope || clearance.clear!==true ||
                !matchesSourceVersion(source,clearance.version) || !matchesUserVersion(source,clearance.userVersion)) return;
        }
        const roster=Object.values(this.state().profiles);
        const profiles=roster.filter(p=>eventGate(p,this.usesMvuAffinity) && this.host.available(p,roster) &&
            !Object.values(p.events).some(e=>!isTerminalEvent(e))).sort((a,b)=>(a.scoreLog.at(-1)?.source.index ?? 0)-(b.scoreLog.at(-1)?.source.index ?? 0));
        if(profiles[0]) try {await this.generate(profiles[0].id,{automatic:true});} catch(error) {
            if(!['CANCELLED','STALE_TASK','AUTO_START_DISABLED'].includes(error.code)) this.lastAutoFailure=Date.now();
        }
    }
    async restore(document) {
        if(document?.scope!==this.store.scope) fail('STALE_SCOPE','只允许恢复当前聊天的档案');
        const restored=readDocument(document,this.store.scope);
        project(restored,this.store.sources());
        const checkRanks=current=>{
            for(const [id,config] of Object.entries(current.roster)) {
                if(!restored.roster[id] || rankPolicy(restored.roster[id]).rankCount!==rankPolicy(config).rankCount) {
                    fail('RANK_SYSTEM_LOCKED','恢复档案不能移除角色或更改已经确定的阶级方案');
                }
            }
        };
        checkRanks(this.store.document);
        this.abort();
        return this.store.enqueue(next=>{checkRanks(next);Object.assign(next,restored);});
    }
    export() {return JSON.stringify(this.store.document,null,2);}
    dispose() {this.abort();this.releaseLease();this.channel?.close();this.disposed=true;this.listeners.clear();}
}
