import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import {assert,string} from './adapters.mjs';
import {atomicPrivateWrite} from './private-files.mjs';
import {ChangeReviews} from './change-reviews.mjs';
import {snapshotTree,withIsolatedWorktree} from './git-checkpoints.mjs';
import {sourcePage,sourceHash,sourceBudget} from './source-pages.mjs';

export const MAX_VERIFICATION_LOG_BYTES=2*1024*1024;
export const MAX_VERIFICATION_RUNS_PER_ITEM=20;
const now=()=>new Date().toISOString();
const sha256=value=>createHash('sha256').update(value).digest('hex');
const schema=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const id={type:'string'};

export const VERIFICATION_TOOLS=[
  {
    name:'work_run_verification',
    description:'Run the human-registered immutable verification command (and any active adversarial QA test suite) for a task. Agents cannot supply custom commands. Captures exit code, SHA-256 log digest, and exact Git HEAD/worktree fingerprint required before work_verify_task can pass.',
    inputSchema:schema({planId:id,itemId:id,worktreeId:id,agentId:id},['planId','itemId'])
  },
  {
    name:'work_read_verification_log',
    description:'Read bounded pages of a saved execution-backed verification run log by runId. Verifies the saved log matches its recorded SHA-256 digest.',
    inputSchema:schema({planId:id,itemId:id,runId:id,offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:16000}},['planId','runId']),
    annotations:{readOnlyHint:true}
  }
];

function normalizeCommand(value,label='verification command'){
  if(Array.isArray(value)){
    assert(value.length>=1&&value.length<=64,`${label} argv must have 1–64 entries`);
    return value.map((v,i)=>string(v,`${label}[${i}]`,2000));
  }
  return string(value,label,2000);
}

export function normalizeVerificationSpec(input){
  if(input===null||input===undefined)return null;
  assert(input&&typeof input==='object'&&!Array.isArray(input),'Verification spec must be an object');
  const command=normalizeCommand(input.command,'verification command');
  const mode=input.mode??'host';
  assert(['host','docker'].includes(mode),'Verification mode must be host or docker');
  let containerId=input.containerId||null;
  if(containerId!==null){
    assert(typeof containerId==='string'&&/^[a-f0-9]{12,64}$/.test(containerId),'Invalid Docker container ID');
  }
  const timeoutMs=input.timeoutMs??120000;
  assert(Number.isInteger(timeoutMs)&&timeoutMs>=1000&&timeoutMs<=600000,'Verification timeoutMs must be an integer between 1,000 and 600,000');
  const required=input.required??true;
  assert(typeof required==='boolean','Verification required flag must be a boolean');
  const isolate=input.isolate??false;
  assert(typeof isolate==='boolean','Verification isolate flag must be a boolean');
  const requireAdversarialQa=input.requireAdversarialQa??false;
  assert(typeof requireAdversarialQa==='boolean','requireAdversarialQa must be a boolean');
  const adversarialCommand=input.adversarialCommand?normalizeCommand(input.adversarialCommand,'adversarial verification command'):null;
  const canonical={command,mode,containerId,timeoutMs,required,isolate,requireAdversarialQa,adversarialCommand};
  return {...canonical,specHash:sha256(JSON.stringify(canonical))};
}

function spawnCommand(command,cwd,{mode='host',containerId=null,dockerBin='docker',timeoutMs=120000,env={}}={}){
  return new Promise((resolve,reject)=>{
    let bin,args;
    if(mode==='docker'){
      assert(containerId,'Docker verification mode requires a linked or configured containerId',409);
      bin=dockerBin||'docker';
      args=Array.isArray(command)?['exec',containerId,...command]:['exec',containerId,'/bin/sh','-lc',command];
    }else if(Array.isArray(command)){
      bin=command[0];
      args=command.slice(1);
    }else if(process.platform==='win32'){
      bin='cmd.exe';
      args=['/d','/s','/c',command];
    }else{
      bin='/bin/sh';
      args=['-c',command];
    }
    const started=Date.now();
    let chunks=[],bytes=0,truncated=false,timedOut=false,settled=false;
    const child=spawn(bin,args,{
      cwd:mode==='docker'?undefined:cwd,
      shell:false,
      stdio:['ignore','pipe','pipe'],
      env:{...process.env,CI:'1',GIT_TERMINAL_PROMPT:'0',GIT_PAGER:'cat',...env}
    });
    const finish=(err,result)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      err?reject(err):resolve(result);
    };
    const append=buf=>{
      if(truncated)return;
      if(bytes+buf.length>MAX_VERIFICATION_LOG_BYTES){
        const remaining=Math.max(0,MAX_VERIFICATION_LOG_BYTES-bytes);
        if(remaining>0)chunks.push(buf.subarray(0,remaining));
        bytes=MAX_VERIFICATION_LOG_BYTES;
        truncated=true;
        try{child.kill('SIGTERM');}catch{}
        return;
      }
      chunks.push(buf);
      bytes+=buf.length;
    };
    const timer=setTimeout(()=>{
      timedOut=true;
      try{child.kill('SIGTERM');}catch{}
      setTimeout(()=>{try{child.kill('SIGKILL');}catch{}},1500).unref?.();
    },timeoutMs);
    child.on('error',error=>finish(Object.assign(new Error(`Verification process failed to start: ${error.message}`),{status:502})));
    child.stdout.on('data',append);
    child.stderr.on('data',append);
    child.on('close',(code,signal)=>{
      const output=Buffer.concat(chunks).toString('utf8');
      finish(null,{
        exitCode:typeof code==='number'?code:1,
        signal:signal||null,
        timedOut,
        truncated,
        durationMs:Date.now()-started,
        output
      });
    });
  });
}

export class VerificationRunner {
  constructor(plane,{reviews,execute=spawnCommand}={}){
    this.plane=plane;
    this.reviews=reviews||new ChangeReviews(plane);
    this.execute=execute;
    this.running=new Set();
  }
  effectiveSpec(plan,item){
    return item?.verificationSpec||plan?.verificationSpec||null;
  }
  logPath(runId){
    assert(/^[a-f0-9-]{36}$/.test(runId),'Invalid verification run ID');
    return path.join(this.plane.root,'.heloscrum/verifications',runId+'.log');
  }
  async resolveTarget(plan,item,{worktreeId,agentId}={}){
    const project=plan.project;
    let targetAgent=null;
    if(agentId){
      targetAgent=this.plane.data.tasks.find(t=>t.id===agentId&&t.project===project);
      assert(targetAgent,'Target agent not found in this project',404);
    }else if(worktreeId){
      targetAgent=this.plane.data.tasks.find(t=>t.worktreeId===worktreeId&&t.project===project)||null;
    }else if(item?.ownerId){
      targetAgent=this.plane.data.tasks.find(t=>t.id===item.ownerId&&t.project===project)||null;
    }
    const resolvedWorktreeId=worktreeId||targetAgent?.worktreeId||null;
    assert(this.plane.git,'Git adapter is unavailable for execution-backed verification',503);
    let worktree;
    if(resolvedWorktreeId){
      worktree=await this.plane.git.resolve(project,resolvedWorktreeId);
    }else{
      const all=await this.plane.git.worktrees(project);
      worktree=all.find(w=>w.path===project)||all[0];
      assert(worktree,'No Git worktree found for verification',409);
    }
    return {worktree,targetAgent};
  }
  async run(actor,{planId,itemId,worktreeId,agentId,adversarialSuiteId}={}){
    const plan=this.plane.work.available(actor,planId);
    assert(plan.status==='active'||actor.human,'Start the plan before running verification',409);
    const item=plan.items.find(i=>i.id===itemId);
    assert(item,'Task not found in this plan',404);
    const spec=this.effectiveSpec(plan,item);
    assert(spec,'No verification command is registered for this task or plan. Ask the project owner to configure one.',409);
    const {worktree,targetAgent}=await this.resolveTarget(plan,item,{worktreeId,agentId});
    const lockKey=`${plan.id}:${item.id}:${worktree.id}`;
    assert(!this.running.has(lockKey),'Verification is already running for this task and worktree',409);
    this.running.add(lockKey);
    try{
      const adversarialSuite=this.plane.adversarial?this.plane.adversarial.activeSuite(plan,item,adversarialSuiteId):null;
      const overlayFiles=adversarialSuite?await this.plane.adversarial.loadFiles(adversarialSuite):[];
      const pre=await this.reviews.fingerprint(plan.project,worktree.id);
      let resolvedContainerId=spec.containerId||null;
      if(spec.mode==='docker'){
        resolvedContainerId||=targetAgent?.containerIds?.[0]||null;
        assert(resolvedContainerId,'Docker verification requires a configured or linked container',409);
        assert(this.plane.docker,'Docker adapter is unavailable',503);
        await this.plane.docker.validate(resolvedContainerId);
      }
      const useIsolation=Boolean(adversarialSuite||spec.isolate)&&spec.mode==='host';
      let result;
      if(useIsolation){
        const snap=await snapshotTree(this.plane.git,worktree.path,`HeloScrum isolated verification snapshot for ${item.title}`);
        result=await withIsolatedWorktree(this.plane.git,plan.project,snap.commitSha,overlayFiles,async isolatedDir=>{
          const primary=await this.execute(spec.command,isolatedDir,{mode:'host',timeoutMs:spec.timeoutMs,env:{HELOSCRUM_VERIFICATION:'1',HELOSCRUM_ISOLATED:'1'}});
          if(adversarialSuite&&spec.adversarialCommand&&primary.exitCode===0&&!primary.timedOut){
            const adv=await this.execute(spec.adversarialCommand,isolatedDir,{mode:'host',timeoutMs:spec.timeoutMs,env:{HELOSCRUM_VERIFICATION:'1',HELOSCRUM_ISOLATED:'1',HELOSCRUM_ADVERSARIAL:'1'}});
            return {
              exitCode:adv.exitCode,
              signal:adv.signal,
              timedOut:adv.timedOut,
              truncated:primary.truncated||adv.truncated,
              durationMs:primary.durationMs+adv.durationMs,
              output:`[Primary verification]\n${primary.output}\n\n[Adversarial QA verification]\n${adv.output}`
            };
          }
          return primary;
        });
      }else{
        assert(!adversarialSuite,'Adversarial QA overlay requires host isolated worktree execution',409);
        result=await this.execute(spec.command,worktree.path,{
          mode:spec.mode,
          containerId:resolvedContainerId,
          dockerBin:this.plane.docker?.executable||'docker',
          timeoutMs:spec.timeoutMs,
          env:{HELOSCRUM_VERIFICATION:'1'}
        });
        const postHead=(await this.plane.git.command(worktree.path,['rev-parse','--verify','HEAD'])).trim();
        assert(postHead===pre.head,'Worktree HEAD changed during verification. Re-run verification on a stable commit.',409);
      }
      const runId=randomUUID();
      const output=result.output||'';
      const logSha256=sha256(output);
      const file=this.logPath(runId);
      await mkdir(path.dirname(file),{recursive:true,mode:0o700});
      await atomicPrivateWrite(file,output);
      const passed=result.exitCode===0&&!result.timedOut;
      const record={
        id:runId,
        planId:plan.id,
        itemId:item.id,
        project:plan.project,
        agentId:targetAgent?.id||null,
        worktreeId:worktree.id,
        branch:worktree.branch,
        head:pre.head,
        worktreeFingerprint:pre.fingerprint,
        filesChanged:pre.files.length,
        specHash:spec.specHash,
        command:spec.command,
        mode:spec.mode,
        containerId:resolvedContainerId,
        isolated:useIsolation,
        adversarialSuiteId:adversarialSuite?.id||null,
        adversarialBundleSha256:adversarialSuite?.bundleSha256||null,
        exitCode:result.exitCode,
        signal:result.signal||null,
        passed,
        timedOut:result.timedOut,
        truncated:result.truncated,
        durationMs:result.durationMs,
        logSha256,
        logBytes:Buffer.byteLength(output,'utf8'),
        logPreview:output.slice(-4000),
        triggeredBy:actor.id,
        triggeredByName:actor.role||actor.title||'You',
        at:now()
      };
      await this.plane.work.serial(async()=>{
        const old=this.plane.work.available(actor,plan.id);
        const updated=structuredClone(old);
        const targetItem=updated.items.find(i=>i.id===item.id);
        assert(targetItem,'Task was removed while verification ran',409);
        targetItem.verificationRuns=[...(targetItem.verificationRuns||[]),record].slice(-MAX_VERIFICATION_RUNS_PER_ITEM);
        targetItem.latestVerificationRun=record;
        targetItem.updatedAt=now();
        updated.revision++;
        this.plane.work.event(updated,actor,passed?'Verification passed':'Verification failed',`${targetItem.title} · exit ${record.exitCode} · ${record.durationMs}ms · HEAD ${record.head.slice(0,10)} · log ${record.logSha256.slice(0,12)}${record.adversarialSuiteId?' · adversarial QA':''}`);
        await this.plane.work.store(updated,old);
      });
      // Hook Pillar 2: auto-save non-destructive green checkpoint on pass & feed loop detector.
      let checkpoint=null,loopStatus=null;
      if(passed&&targetAgent&&this.plane.checkpoints){
        try{
          checkpoint=await this.plane.checkpoints.create(targetAgent,{
            status:'green',
            summary:`Green verification for ${item.title} (exit 0, log ${logSha256.slice(0,12)})`,
            planId:plan.id,
            itemId:item.id,
            verificationRunId:runId,
            logSha256,
            actorId:actor.id,
            actorName:actor.role||actor.title||'You'
          });
        }catch{}
      }
      if(targetAgent&&this.plane.loopDetector){
        try{
          loopStatus=await this.plane.loopDetector.observeVerificationRun(targetAgent,record,output);
        }catch{}
      }
      return {...record,...(checkpoint?{checkpoint}:{}),...(loopStatus?{loopStatus}:{})};
    }finally{
      this.running.delete(lockKey);
    }
  }
  async readLog(actor,{planId,itemId,runId,offset=0,limit=8000}={}){
    const plan=this.plane.work.available(actor,planId);
    const items=itemId?plan.items.filter(i=>i.id===itemId):plan.items;
    let found=null;
    for(const item of items){
      const match=(item.verificationRuns||[]).find(r=>r.id===runId);
      if(match){found=match;break;}
    }
    assert(found,'Verification run not found in this plan',404);
    assert(Number.isInteger(offset)&&offset>=0,'Use a nonnegative log offset');
    assert(Number.isInteger(limit)&&limit>=1&&limit<=16000,'Use a log page size between 1 and 16,000 characters');
    const text=await readFile(this.logPath(found.id),'utf8');
    assert(sha256(text)===found.logSha256,'Saved verification log digest mismatch',409);
    return sourcePage(text,{runId:found.id,planId:plan.id,itemId:found.itemId,exitCode:found.exitCode,passed:found.passed,head:found.head,worktreeFingerprint:found.worktreeFingerprint,logSha256:found.logSha256,offset,limit,budget:sourceBudget(this.plane)});
  }
  async checkGate(plan,item,{verificationRunId}={}){
    const spec=this.effectiveSpec(plan,item);
    const activeAdversarial=this.plane.adversarial?this.plane.adversarial.activeSuite(plan,item):null;
    if(spec?.requireAdversarialQa&&!activeAdversarial){
      assert(false,'This task requires an independent Adversarial QA test suite before it can be verified Done.',409);
    }
    const mustPass=Boolean((spec&&spec.required!==false)||activeAdversarial);
    if(!mustPass)return {required:false,satisfied:true,run:null};
    const runs=item.verificationRuns||[];
    const candidate=verificationRunId
      ?runs.find(r=>r.id===verificationRunId)
      :[...runs].reverse().find(r=>r.passed&&(!spec||r.specHash===spec.specHash)&&(!activeAdversarial||r.adversarialBundleSha256===activeAdversarial.bundleSha256));
    assert(candidate,'Execution-backed verification is required before approving this task. Run work_run_verification first.',409);
    assert(candidate.passed,'The selected verification run failed (exit code '+candidate.exitCode+'). Re-run verification until it passes.',409);
    if(spec){
      assert(candidate.specHash===spec.specHash,'The registered verification command changed since that run. Re-run work_run_verification.',409);
    }
    if(activeAdversarial){
      assert(candidate.adversarialBundleSha256===activeAdversarial.bundleSha256,'Adversarial QA tests changed or were not included in that verification run. Re-run work_run_verification.',409);
    }
    // Bind execution proof to the live worktree fingerprint so post-run edits cannot bypass verification.
    if(this.plane.git){
      const ownerAgent=item.ownerId?this.plane.data.tasks.find(t=>t.id===item.ownerId&&t.project===plan.project):null;
      const targetWorktreeId=ownerAgent?.worktreeId||candidate.worktreeId;
      assert(targetWorktreeId,'Task has no verifiable worktree bound to the verification run',409);
      const live=await this.reviews.fingerprint(plan.project,targetWorktreeId);
      assert(live.head===candidate.head&&live.fingerprint===candidate.worktreeFingerprint,'Worktree changed since the last passing verification run. Re-run work_run_verification before approving.',409);
    }
    return {required:true,satisfied:true,run:candidate};
  }
  async call(actor,name,input){
    if(name==='work_run_verification')return this.run(actor,input);
    if(name==='work_read_verification_log')return this.readLog(actor,input);
    assert(false,'Unknown verification tool',404);
  }
}
