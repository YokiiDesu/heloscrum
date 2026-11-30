import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {GitAdapter} from '../lib/adapters.mjs';
import {ChangeReviews} from '../lib/change-reviews.mjs';
import {Collaboration} from '../lib/collaboration.mjs';
import {WorkManagement} from '../lib/work-management.mjs';
import {GitCheckpoints} from '../lib/git-checkpoints.mjs';
import {VerificationRunner} from '../lib/verification-runner.mjs';
import {LoopDetector} from '../lib/loop-detector.mjs';
import {loopDecisionAnswers,LOOP_DECISION_QUESTIONS} from '../lib/loop-decision.mjs';

const exec=promisify(execFile);

async function loopFixture({jevHandler}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'heloscrum-loop-test-'));
  const git=new GitAdapter(root);
  await git.command(root,['init','-b','main']);
  await git.command(root,['config','user.name','Test']);
  await git.command(root,['config','user.email','test@example.com']);
  await writeFile(path.join(root,'.gitignore'),'ignored_dir/\n');
  await writeFile(path.join(root,'app.mjs'),'export const val=1;\n');
  await writeFile(path.join(root,'test.mjs'),`import {val} from './app.mjs';\nif(val!==1){console.error('VAL_MISMATCH',val);process.exit(1);}\nconsole.log('GREEN');\n`);
  await git.command(root,['add','.']);
  await git.command(root,['commit','-m','init']);

  const wBuilder=await git.create(root,'feat/loop-builder');
  const wCoach=await git.create(root,'feat/loop-coach');
  let nowMs=Date.parse('2026-11-29T12:00:00Z');
  const tasks=[
    {id:'agent-builder',role:'Builder',title:'Builder',prompt:'Build',summary:'Builder',project:root,path:wBuilder.path,worktreeId:wBuilder.id,branch:wBuilder.branch,phase:'launched',pane:'pane-0',kind:'codex',roleType:'worker',supportAgentId:'agent-coach'},
    {id:'agent-coach',role:'Therapist',title:'Therapist',prompt:'Coach',summary:'Coach',project:root,path:wCoach.path,worktreeId:wCoach.id,branch:wCoach.branch,phase:'launched',pane:'pane-1',kind:'codex',roleType:'recovery'}
  ];
  const plane={
    root,
    git,
    data:{
      project:root,
      tasks,
      events:[],
      contextSettings:jevHandler?{decisionConnectionId:'jev-1',budgetTokens:32000,toolResultChars:12000}:{decisionConnectionId:null,budgetTokens:32000,toolResultChars:12000}
    },
    projects:{project:p=>{assert.equal(p,root);return p;}},
    task:(id,p=root)=>{const t=tasks.find(x=>x.id===id&&x.project===p);if(!t)throw Error('not found');return t;},
    save:async()=>{},
    herdr:{list:async()=>tasks.map(t=>({pane_id:t.pane,interactive_ready:true,agent_status:'idle'})),prompt:async()=>{}},
    record:async()=>{},
    ai:jevHandler?{decide:jevHandler}:null
  };
  plane.collaboration=new Collaboration(plane);
  plane.checkpoints=new GitCheckpoints(plane);
  plane.loopDetector=new LoopDetector(plane,{clock:()=>nowMs});
  plane.verification=new VerificationRunner(plane);
  plane.work=new WorkManagement(plane);
  const human=plane.work.human(root);
  const draft=await plane.work.saveDraft(human,{
    requestId:crypto.randomUUID(),
    instructions:'Keep val=1',
    participantIds:[tasks[0].id],
    strategy:'assigned',
    changePolicy:'autonomous',
    kind:'plan',
    verificationSpec:{command:[process.execPath,'test.mjs'],mode:'host',timeoutMs:15000},
    items:[{title:'Task A',ownerId:tasks[0].id}]
  });
  const plan=await plane.work.start(human,{planId:draft.id,expectedRevision:draft.revision});
  return {root,git,plane,tasks,human,plan,wBuilder,advance:ms=>{nowMs+=ms;},close:()=>rm(root,{recursive:true,force:true})};
}

test('non-destructive green checkpoints preserve branch HEAD and roll back cleanly with safety snapshot',async()=>{
  const f=await loopFixture();
  try{
    const reviews=new ChangeReviews(f.plane);
    const headBefore=(await f.git.command(f.wBuilder.path,['rev-parse','HEAD'])).trim();
    // Create an ignored directory (like node_modules) that must survive rollback.
    await mkdir(path.join(f.wBuilder.path,'ignored_dir'),{recursive:true});
    await writeFile(path.join(f.wBuilder.path,'ignored_dir/cache.txt'),'keep-me');
    // Modify tracked file to a passing green state (with comment) and stage nothing.
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'// green v1\nexport const val=1;\n');
    const run=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId:f.plan.items[0].id});
    assert.equal(run.passed,true);
    assert.ok(run.checkpoint);
    assert.match(run.checkpoint.ref,/^refs\/heloscrum\/checkpoints\/agent-builder\/1$/);
    // HEAD and real staging index must be untouched!
    assert.equal((await f.git.command(f.wBuilder.path,['rev-parse','HEAD'])).trim(),headBefore);
    const statusAfterGreen=await f.git.status(f.wBuilder.path);
    assert.equal(statusAfterGreen.some(s=>s.staged),false);

    // Agent makes breaking edits + creates stray untracked file.
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=999;\n');
    await writeFile(path.join(f.wBuilder.path,'stray.mjs'),'// should be cleaned on rollback\n');
    const badFp=await reviews.fingerprint(f.root,f.wBuilder.id);

    // Non-human cannot roll back; stale fingerprint rejects.
    await assert.rejects(f.plane.checkpoints.restore(f.tasks[0],{taskId:f.tasks[0].id,checkpointId:run.checkpoint.id,expectedFingerprint:badFp.fingerprint}),/Only the project owner/);
    await assert.rejects(f.plane.checkpoints.restore(f.human,{taskId:f.tasks[0].id,checkpointId:run.checkpoint.id,expectedFingerprint:'0'.repeat(64)}),/Worktree changed/);

    // Human rolls back to green checkpoint #1.
    const restored=await f.plane.checkpoints.restore(f.human,{taskId:f.tasks[0].id,checkpointId:run.checkpoint.id,expectedFingerprint:badFp.fingerprint});
    assert.equal(restored.safetyCheckpoint.status,'pre_rollback');
    assert.equal(await readFile(path.join(f.wBuilder.path,'app.mjs'),'utf8'),'// green v1\nexport const val=1;\n');
    await assert.rejects(stat(path.join(f.wBuilder.path,'stray.mjs')));
    // Ignored directory survived!
    assert.equal(await readFile(path.join(f.wBuilder.path,'ignored_dir/cache.txt'),'utf8'),'keep-me');
    // Branch HEAD still untouched!
    assert.equal((await f.git.command(f.wBuilder.path,['rev-parse','HEAD'])).trim(),headBefore);
  }finally{await f.close();}
});

test('deterministic loop detector catches repeated failures, oscillation, thrashing, and opt-in Recovery Coach alerts',async()=>{
  const f=await loopFixture();
  try{
    const itemId=f.plan.items[0].id;
    // Start with a green run so rollback target exists.
    await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});

    // Fail 1 (state A)
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=2;\n');
    let r=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});
    assert.equal(r.loopStatus.severity,'healthy');

    // Fail 2 (state B)
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=3;\n');
    r=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});
    assert.equal(r.loopStatus.severity,'watch');

    // Fail 3 (oscillates back to state A -> triggers oscillation + 3 consecutive failures -> stuck!)
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=2;\n');
    r=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});
    assert.equal(r.loopStatus.severity,'stuck');
    assert.equal(r.loopStatus.signals.oscillationDetected,true);
    assert.equal(r.loopStatus.recommendedAction,'rollback_to_green');
    // Auto-alert is opt-in (false by default), so no support request yet!
    assert.equal(f.plane.collaboration.data.supportRequests.length,0);

    // Enable opt-in autoAlertCoach and trigger another failure -> Recovery Coach is alerted once (then cooldown blocks repeat).
    await f.plane.loopDetector.configurePolicy(f.human,{autoAlertCoach:true,cooldownMs:300000});
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=4;\n');
    r=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});
    assert.equal(r.loopStatus.autoAlert.sent,true);
    assert.equal(f.plane.collaboration.data.supportRequests.length,1);

    // Immediate next failure respects cooldown.
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=5;\n');
    r=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});
    assert.equal(r.loopStatus.autoAlert.sent,false);
    assert.ok(r.loopStatus.autoAlert.cooldownRemainingMs>0);

    // Fixing the code resets loop telemetry cleanly!
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const val=1;\n');
    r=await f.plane.verification.run(f.tasks[0],{planId:f.plan.id,itemId});
    assert.equal(r.passed,true);
    assert.equal(r.loopStatus.severity,'healthy');
    assert.equal(r.loopStatus.signals.consecutiveFailures,0);
    assert.equal(r.loopStatus.signals.oscillationDetected,false);
  }finally{await f.close();}
});

test('Jev loop decision validates choice + noul strictly, honors confidence gate, and degrades cleanly on failure',async()=>{
  let mode='spinning';
  const calls=[];
  const f=await loopFixture({
    jevHandler:async(connId,state,questions)=>{
      calls.push({connId,state,questions});
      if(mode==='spinning'){
        return {model:'jev-latest',usage:{input_tokens:420,output_tokens:18},answers:{
          loopState:{type:'choice',choice:'spinning',confidence:0.86,probabilities:{progressing:0.05,spinning:0.85,blocked_external:0.05,needs_rollback:0.05}},
          notifyCoach:{type:'noul',noul:0.82}
        }};
      }
      if(mode==='low-confidence'){
        return {model:'jev-latest',usage:{input_tokens:400,output_tokens:16},answers:{
          loopState:{type:'choice',choice:'needs_rollback',confidence:0.42,probabilities:{progressing:0.28,spinning:0.22,blocked_external:0.15,needs_rollback:0.35}},
          notifyCoach:{type:'noul',noul:0.4}
        }};
      }
      if(mode==='malformed'){
        return {model:'jev-latest',answers:{loopState:{type:'choice',choice:'spinning',confidence:0.9,probabilities:{progressing:0.5,spinning:0.9,blocked_external:0,needs_rollback:0}},notifyCoach:{type:'noul',noul:0.5}}};
      }
      throw Object.assign(Error('upstream 503'),{status:502});
    }
  });
  try{
    // Record two red step checkpoints to reach watch.
    await f.plane.loopDetector.recordStepCheckpoint(f.tasks[0],{status:'red',summary:'Attempt 1 failed',nextStep:'Try again'});
    await f.plane.loopDetector.recordStepCheckpoint(f.tasks[0],{status:'red',summary:'Attempt 2 failed',nextStep:'Try again'});
    const high=await f.plane.loopDetector.inspect(f.tasks[0].id,{evaluateJev:true,forceJev:true});
    assert.equal(high.source,'jev');
    assert.equal(high.severity,'stuck');
    assert.equal(high.recommendedAction,'alert_coach');
    assert.equal(high.jev.loopState.choice,'spinning');
    assert.equal(high.jev.notifyCoach.probability,0.82);

    mode='low-confidence';
    const low=await f.plane.loopDetector.inspect(f.tasks[0].id,{evaluateJev:true,forceJev:true});
    assert.equal(low.source,'rules · Jev below configured confidence gate');

    mode='malformed';
    const bad=await f.plane.loopDetector.inspect(f.tasks[0].id,{evaluateJev:true,forceJev:true});
    assert.equal(bad.source,'rules · Jev unavailable');
    assert.match(bad.jevError,/invalid loopState/);

    assert.throws(()=>loopDecisionAnswers({loopState:{type:'choice',choice:'progressing',confidence:0.9,probabilities:{progressing:0.9,spinning:0.1,blocked_external:0,needs_rollback:0}},notifyCoach:{type:'noul',noul:1.5}}),/invalid notifyCoach/);
    assert.ok(LOOP_DECISION_QUESTIONS.loopState&&LOOP_DECISION_QUESTIONS.notifyCoach);
  }finally{await f.close();}
});

test('evaluate-loop-decisions dry-run reports zero paid calls and all labeled fixtures',async()=>{
  const {stdout}=await exec(process.execPath,['scripts/evaluate-loop-decisions.mjs'],{cwd:process.cwd()});
  const parsed=JSON.parse(stdout);
  assert.equal(parsed.paidCalls,0);
  assert.ok(parsed.cases.length>=6);
});
