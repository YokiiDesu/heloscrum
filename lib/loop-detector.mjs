import {createHash,randomUUID} from 'node:crypto';
import {assert,string} from './adapters.mjs';
import {ChangeReviews} from './change-reviews.mjs';
import {LOOP_DECISION_POLICY,LOOP_DECISION_QUESTIONS,loopDecisionState,loopDecisionAnswers} from './loop-decision.mjs';

const now=()=>new Date().toISOString();
const sha256=value=>createHash('sha256').update(value).digest('hex');
const schema=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});

export const DEFAULT_LOOP_POLICY=Object.freeze({
  enabled:true,
  autoAlertCoach:false,
  maxConsecutiveFailures:3,
  maxThrashCount:3,
  maxStepsSinceGreen:12,
  cooldownMs:300000
});

export const CHECKPOINT_TOOLS=[
  {
    name:'work_step_checkpoint',
    description:'Record a structured step-journal checkpoint with observed evidence, status (green/red/manual), and next step. Captures a non-destructive Git ref snapshot of your current worktree without modifying branch HEAD or index, and evaluates loop/thrashing signals.',
    inputSchema:schema({
      planId:{type:'string'},
      itemId:{type:'string'},
      status:{type:'string',enum:['green','red','manual']},
      summary:{type:'string',maxLength:2000},
      nextStep:{type:'string',maxLength:1000},
      verificationRunId:{type:'string'}
    },['summary','nextStep'])
  },
  {
    name:'work_checkpoint_list',
    description:'List your saved non-destructive Git checkpoints, step journal entries, and current deterministic/Jev loop-detection status.',
    inputSchema:schema({limit:{type:'integer',minimum:1,maximum:50}}),
    annotations:{readOnlyHint:true}
  }
];

function normalizeFailureSignature(output,exitCode){
  const tail=String(output||'')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g,'<ts>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g,'<dur>')
    .replace(/0x[0-9a-f]+/gi,'<hex>')
    .trim()
    .slice(-1200);
  return sha256(`${exitCode}:${tail}`);
}

function sameFileSet(a=[],b=[]){
  if(!a.length||!b.length)return false;
  const setA=new Set(a),setB=new Set(b);
  let overlap=0;
  for(const f of setA)if(setB.has(f))overlap++;
  return overlap/Math.max(setA.size,setB.size)>=0.75;
}

export function normalizeLoopPolicy(input,previous=DEFAULT_LOOP_POLICY){
  assert(input&&typeof input==='object'&&!Array.isArray(input),'Loop policy must be an object');
  const next={...DEFAULT_LOOP_POLICY,...previous};
  for(const key of ['enabled','autoAlertCoach']){
    if(input[key]!==undefined){
      assert(typeof input[key]==='boolean',`${key} must be a boolean`);
      next[key]=input[key];
    }
  }
  const intRange=(key,min,max)=>{
    if(input[key]!==undefined){
      assert(Number.isInteger(input[key])&&input[key]>=min&&input[key]<=max,`${key} must be an integer between ${min} and ${max}`);
      next[key]=input[key];
    }
  };
  intRange('maxConsecutiveFailures',2,20);
  intRange('maxThrashCount',2,20);
  intRange('maxStepsSinceGreen',3,100);
  intRange('cooldownMs',30000,3600000);
  return next;
}

export class LoopDetector {
  constructor(plane,{reviews,clock=Date.now}={}){
    this.plane=plane;
    this.reviews=reviews||new ChangeReviews(plane);
    this.clock=clock;
    plane.data.loopMonitor||={policies:{},agents:{}};
  }
  get data(){
    this.plane.data.loopMonitor||={policies:{},agents:{}};
    return this.plane.data.loopMonitor;
  }
  policy(project){
    return {...DEFAULT_LOOP_POLICY,...(this.data.policies[project]||{})};
  }
  async configurePolicy(actor,input){
    assert(actor?.human,'Only the project owner can configure autonomous loop detection policy',403);
    const project=this.plane.projects.project(actor.project);
    const current=this.policy(project);
    const next=normalizeLoopPolicy(input,current);
    this.data.policies[project]=next;
    await this.plane.record('Loop policy updated',`enabled=${next.enabled}, autoAlertCoach=${next.autoAlertCoach}, maxFailures=${next.maxConsecutiveFailures}`,project);
    return next;
  }
  tracker(task){
    this.data.agents[task.id]||={
      taskId:task.id,
      project:task.project,
      consecutiveFailures:0,
      sameErrorRepeats:0,
      lastFailureSig:null,
      thrashCount:0,
      oscillationDetected:false,
      stepsSinceGreen:0,
      recentFingerprints:[],
      lastChangedFiles:[],
      recentFailurePreviews:[],
      lastGreenAt:null,
      lastEvalAt:0,
      lastAutoAlertAt:0,
      lastAssessment:null
    };
    return this.data.agents[task.id];
  }
  classifyDeterministic(task,t,failedToolStreak,policy){
    const reasons=[];
    let severity='healthy';
    let recommendedAction='continue';
    if(t.consecutiveFailures>=policy.maxConsecutiveFailures){
      severity='stuck';
      reasons.push(`${t.consecutiveFailures} consecutive verification failures (threshold ${policy.maxConsecutiveFailures})`);
    }else if(t.consecutiveFailures>=Math.max(2,policy.maxConsecutiveFailures-1)){
      severity='watch';
      reasons.push(`${t.consecutiveFailures} consecutive verification failures`);
    }
    if(t.sameErrorRepeats>=2){
      severity='stuck';
      reasons.push(`Identical failure signature repeated ${t.sameErrorRepeats} times`);
    }
    if(t.oscillationDetected){
      severity=t.consecutiveFailures>=2?'stuck':'watch';
      reasons.push('Worktree oscillated back to a previously failed state');
    }
    if(t.thrashCount>=policy.maxThrashCount){
      severity='stuck';
      reasons.push(`Edited the same file set ${t.thrashCount} consecutive times without a green check`);
    }else if(t.thrashCount>=Math.max(2,policy.maxThrashCount-1)){
      if(severity==='healthy')severity='watch';
      reasons.push(`Repeated edits to the same files (${t.thrashCount}x)`);
    }
    if(t.stepsSinceGreen>=policy.maxStepsSinceGreen){
      if(severity==='healthy')severity='watch';
      reasons.push(`${t.stepsSinceGreen} steps recorded since the last green checkpoint`);
    }
    if(failedToolStreak>=3){
      if(severity==='healthy')severity='watch';
      reasons.push(`${failedToolStreak} consecutive failed tool calls in recent transcript`);
    }
    const staleState=t.lastGreenAt&&task.agentState?.at&&Date.parse(task.agentState.at)<=Date.parse(t.lastGreenAt);
    if(!staleState&&task.agentState?.state==='stuck'&&task.agentState?.source==='agent'){
      severity='stuck';
      reasons.push(`Agent explicitly reported state=stuck: ${task.agentState.reason}`);
    }
    const lastGreen=this.plane.checkpoints?.latestGreen(task.id,task.project)||task.lastGreenCheckpoint||null;
    if(severity==='stuck'){
      recommendedAction=lastGreen&&(t.oscillationDetected||t.consecutiveFailures>=policy.maxConsecutiveFailures)?'rollback_to_green':'alert_coach';
    }else if(severity==='watch'){
      recommendedAction='inspect';
    }
    return {severity,reasons,recommendedAction,lastGreen};
  }
  async observeVerificationRun(task,runRecord,output=''){
    const t=this.tracker(task);
    const policy=this.policy(task.project);
    if(runRecord.passed){
      t.consecutiveFailures=0;
      t.sameErrorRepeats=0;
      t.lastFailureSig=null;
      t.thrashCount=0;
      t.oscillationDetected=false;
      t.stepsSinceGreen=0;
      t.recentFingerprints=[];
      t.lastChangedFiles=[];
      t.recentFailurePreviews=[];
      t.lastGreenAt=runRecord.at||now();
      if(task.agentState?.state==='stuck'){
        task.agentState={state:'focused',reason:'Execution-backed verification passed after prior stuck state',nextStep:'Continue with review or next task',source:'loop-detector',at:t.lastGreenAt};
      }
      await this.plane.save();
      return this.inspect(task.id,{evaluateJev:false,allowAutoAlert:false});
    }
    t.consecutiveFailures++;
    t.stepsSinceGreen++;
    const sig=normalizeFailureSignature(output||runRecord.logPreview,runRecord.exitCode);
    if(sig===t.lastFailureSig)t.sameErrorRepeats++;
    else{t.lastFailureSig=sig;t.sameErrorRepeats=1;}
    t.recentFailurePreviews=[...(t.recentFailurePreviews||[]),`exit ${runRecord.exitCode}: ${String(output||runRecord.logPreview||'').trim().slice(-300)}`].slice(-4);
    const fp=runRecord.worktreeFingerprint;
    if(fp){
      const prev=t.recentFingerprints||[];
      if(prev.length>=2&&prev.slice(0,-1).includes(fp)&&prev.at(-1)!==fp){
        t.oscillationDetected=true;
      }
      t.recentFingerprints=[...prev,fp].slice(-12);
    }
    let changedFiles=[];
    if(this.plane.git&&task.worktreeId){
      try{changedFiles=(await this.plane.git.status(task.path)).map(f=>f.path);}catch{}
    }
    if(changedFiles.length&&sameFileSet(changedFiles,t.lastChangedFiles))t.thrashCount++;
    else if(changedFiles.length)t.thrashCount=1;
    t.lastChangedFiles=changedFiles;
    await this.plane.save();
    return this.inspect(task.id,{evaluateJev:policy.enabled,allowAutoAlert:policy.enabled&&policy.autoAlertCoach});
  }
  async recordStepCheckpoint(actor,input){
    const task=this.plane.task(actor.id,actor.project);
    const status=input.status||'manual';
    const summary=string(input.summary,'step checkpoint summary',2000);
    const nextStep=string(input.nextStep,'next step',1000);
    let checkpoint=null,changedFiles=[];
    if(this.plane.git&&task.worktreeId&&this.plane.checkpoints){
      checkpoint=await this.plane.checkpoints.create(task,{
        status,
        summary,
        planId:input.planId||null,
        itemId:input.itemId||null,
        verificationRunId:input.verificationRunId||null,
        actorId:task.id,
        actorName:task.role||task.title
      });
      try{changedFiles=(await this.plane.git.status(task.path)).map(f=>f.path);}catch{}
    }
    task.stepJournal||=[];
    const entry={
      id:randomUUID(),
      seq:task.stepJournal.length+1,
      planId:input.planId||null,
      itemId:input.itemId||null,
      status,
      summary,
      nextStep,
      checkpointId:checkpoint?.id||null,
      checkpointRef:checkpoint?.ref||null,
      worktreeFingerprint:checkpoint?.worktreeFingerprint||null,
      filesChanged:changedFiles.length,
      verificationRunId:input.verificationRunId||null,
      at:now()
    };
    task.stepJournal=[...task.stepJournal,entry].slice(-40);
    const t=this.tracker(task);
    if(status==='green'){
      t.consecutiveFailures=0;
      t.sameErrorRepeats=0;
      t.thrashCount=0;
      t.oscillationDetected=false;
      t.stepsSinceGreen=0;
      t.lastGreenAt=entry.at;
    }else{
      t.stepsSinceGreen++;
      if(status==='red')t.consecutiveFailures++;
      if(checkpoint?.worktreeFingerprint){
        const prev=t.recentFingerprints||[];
        if(prev.length>=2&&prev.slice(0,-1).includes(checkpoint.worktreeFingerprint)&&prev.at(-1)!==checkpoint.worktreeFingerprint){
          t.oscillationDetected=true;
        }
        t.recentFingerprints=[...prev,checkpoint.worktreeFingerprint].slice(-12);
      }
      if(changedFiles.length&&sameFileSet(changedFiles,t.lastChangedFiles))t.thrashCount++;
      else if(changedFiles.length)t.thrashCount=1;
      t.lastChangedFiles=changedFiles;
    }
    await this.plane.save();
    const policy=this.policy(task.project);
    const loopStatus=await this.inspect(task.id,{
      evaluateJev:policy.enabled&&status!=='green',
      allowAutoAlert:policy.enabled&&policy.autoAlertCoach&&status!=='green'
    });
    return {entry,checkpoint,loopStatus};
  }
  async inspect(taskId,{evaluateJev=false,forceJev=false,allowAutoAlert=false,project}={}){
    const task=this.plane.task(taskId,project||this.plane.data.project);
    const policy=this.policy(task.project);
    const t=this.tracker(task);
    let recentEvents=[],failedToolStreak=0;
    if(this.plane.transcripts&&this.plane.herdr){
      try{
        const live=(await this.plane.herdr.list().catch(()=>[])).find(a=>a.pane_id===task.pane);
        const history=await this.plane.transcripts.readCurrent(task,live,{full:false});
        recentEvents=history?.events||[];
        for(let i=recentEvents.length-1;i>=0;i--){
          const e=recentEvents[i];
          if(e.type==='tool'){
            if(e.failed||e.status==='failed'||e.status==='error')failedToolStreak++;
            else break;
          }
        }
      }catch{}
    }
    const det=this.classifyDeterministic(task,t,failedToolStreak,policy);
    const signals={
      consecutiveFailures:t.consecutiveFailures,
      sameErrorRepeats:t.sameErrorRepeats,
      thrashCount:t.thrashCount,
      oscillationDetected:t.oscillationDetected,
      stepsSinceGreen:t.stepsSinceGreen,
      failedToolStreak,
      repeatedFiles:t.lastChangedFiles||[],
      recentFailurePreviews:t.recentFailurePreviews||[],
      lastGreenCheckpoint:det.lastGreen
    };
    const info={
      taskId:task.id,
      project:task.project,
      policy,
      signals,
      severity:det.severity,
      reasons:det.reasons,
      recommendedAction:det.recommendedAction,
      rollbackAvailable:Boolean(det.lastGreen),
      lastGreenCheckpoint:det.lastGreen,
      checkpoints:this.plane.checkpoints?this.plane.checkpoints.list(task.id,task.project).slice(0,15):[],
      journal:(task.stepJournal||[]).slice(-15),
      source:'rules',
      jev:null,
      jevError:null,
      autoAlert:null,
      evaluatedAt:now()
    };
    const decisionConnectionId=this.plane.data.contextSettings?.decisionConnectionId||null;
    const shouldCallJev=Boolean(evaluateJev&&decisionConnectionId&&(forceJev||det.severity!=='healthy')&&(forceJev||this.clock()-(t.lastEvalAt||0)>=LOOP_DECISION_POLICY.minEvalIntervalMs));
    if(shouldCallJev){
      t.lastEvalAt=this.clock();
      try{
        const state=await loopDecisionState(this.plane,task,signals,recentEvents);
        const call=()=>this.plane.ai.decide(decisionConnectionId,state,LOOP_DECISION_QUESTIONS);
        const raw=this.plane.context?.measuredCall
          ?await this.plane.context.measuredCall(task,'loop-decision',decisionConnectionId,call,{state,questions:LOOP_DECISION_QUESTIONS})
          :await call();
        const parsed=loopDecisionAnswers(raw.answers);
        info.jev={...parsed,model:raw.model||null,usage:raw.usage||null};
        const {choice,confidence}=parsed.loopState;
        if(confidence>=LOOP_DECISION_POLICY.choiceConfidenceGate){
          if(choice==='needs_rollback'){
            info.severity='stuck';
            info.recommendedAction=det.lastGreen?'rollback_to_green':'alert_coach';
            info.source='jev';
          }else if(choice==='spinning'){
            info.severity='stuck';
            info.recommendedAction=parsed.notifyCoach.probability>=LOOP_DECISION_POLICY.notifyCoachThreshold?'alert_coach':(det.lastGreen?'rollback_to_green':'inspect');
            info.source='jev';
          }else if(choice==='blocked_external'){
            if(info.severity==='healthy')info.severity='watch';
            info.recommendedAction='inspect';
            info.source='jev';
          }else{
            // Jev sees genuine progress; deterministic hard limits still stay visible as watch/stuck.
            info.source=det.severity==='stuck'?'rules with Jev assessment':'jev';
          }
        }else{
          info.source='rules · Jev below configured confidence gate';
        }
      }catch(error){
        info.jevError=error.message;
        info.source='rules · Jev unavailable';
      }
    }
    const wantsCoach=info.severity==='stuck'&&(info.recommendedAction==='alert_coach'||info.recommendedAction==='rollback_to_green'||(info.jev?.notifyCoach?.probability>=LOOP_DECISION_POLICY.notifyCoachThreshold));
    if(allowAutoAlert&&policy.enabled&&policy.autoAlertCoach&&wantsCoach&&task.supportAgentId&&task.roleType!=='recovery'){
      const elapsed=this.clock()-(t.lastAutoAlertAt||0);
      if(elapsed>=policy.cooldownMs){
        try{
          const summary=`Autonomous loop detector flagged ${task.role||task.title} (${info.severity}, source=${info.source}): ${info.reasons.join('; ')||'Repeated failure trajectory'}${det.lastGreen?`. Last green checkpoint: #${det.lastGreen.seq} (${det.lastGreen.ref}).`:''}`;
          const receipt=await this.plane.collaboration.requestSupport(task,{
            goal:`Recover ${task.role||task.title} from detected loop`,
            summary:summary.slice(0,3000),
            attempts:(t.recentFailurePreviews||[]).slice(-6).map(x=>x.slice(0,1000)),
            state:'stuck'
          });
          t.lastAutoAlertAt=this.clock();
          info.autoAlert={sent:true,coachId:task.supportAgentId,requestId:receipt.id,reused:Boolean(receipt.reused),at:now()};
          await this.plane.record('Loop alert sent to Recovery Coach',`${task.role||task.title} · ${info.reasons[0]||info.severity}`,task.project);
        }catch(error){
          info.autoAlert={sent:false,error:error.message};
        }
      }else{
        info.autoAlert={sent:false,cooldownRemainingMs:policy.cooldownMs-elapsed};
      }
    }
    t.lastAssessment={severity:info.severity,recommendedAction:info.recommendedAction,source:info.source,reasons:info.reasons,jev:info.jev,evaluatedAt:info.evaluatedAt};
    await this.plane.save();
    return info;
  }
  async call(actor,name,input={}){
    if(name==='work_step_checkpoint')return this.recordStepCheckpoint(actor,input);
    if(name==='work_checkpoint_list'){
      const limit=input.limit??15;
      const info=await this.inspect(actor.id,{evaluateJev:false,allowAutoAlert:false,project:actor.project});
      return {
        taskId:actor.id,
        severity:info.severity,
        recommendedAction:info.recommendedAction,
        reasons:info.reasons,
        signals:info.signals,
        lastGreenCheckpoint:info.lastGreenCheckpoint,
        checkpoints:info.checkpoints.slice(0,limit),
        journal:info.journal.slice(-limit)
      };
    }
    assert(false,'Unknown checkpoint tool',404);
  }
}
