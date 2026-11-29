import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {GitAdapter} from '../lib/adapters.mjs';
import {Collaboration} from '../lib/collaboration.mjs';
import {WorkManagement} from '../lib/work-management.mjs';
import {VerificationRunner,normalizeVerificationSpec} from '../lib/verification-runner.mjs';
import {GitCheckpoints} from '../lib/git-checkpoints.mjs';
import {assertPrivate} from './private-file-assert.mjs';

async function gitFixture({execute}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'heloscrum-verify-test-'));
  const git=new GitAdapter(root);
  await git.command(root,['init','-b','main']);
  await git.command(root,['config','user.name','Test']);
  await git.command(root,['config','user.email','test@example.com']);
  await writeFile(path.join(root,'app.mjs'),'export const add=(a,b)=>a+b;\n');
  await writeFile(path.join(root,'check.mjs'),`import {add} from './app.mjs';\nif(add(2,3)!==5){console.error('expected 5, got',add(2,3));process.exit(1);}\nconsole.log('ALL PASS');\n`);
  await git.command(root,['add','.']);
  await git.command(root,['commit','-m','init']);

  const wBuilder=await git.create(root,'feat/builder');
  const wQa=await git.create(root,'feat/qa');
  const tasks=[
    {id:'agent-builder',role:'Builder',title:'Builder',prompt:'Build',summary:'Builder',project:root,path:wBuilder.path,worktreeId:wBuilder.id,branch:wBuilder.branch,phase:'launched',pane:'pane-0',kind:'codex'},
    {id:'agent-qa',role:'QA',title:'QA',prompt:'Verify',summary:'QA',project:root,path:wQa.path,worktreeId:wQa.id,branch:wQa.branch,phase:'launched',pane:'pane-1',kind:'codex'}
  ];
  const plane={
    root,
    git,
    docker:{executable:'docker',validate:async id=>{if(id!=='abcdef123456')throw Object.assign(Error('Container not found'),{status:404});}},
    data:{project:root,tasks,events:[]},
    projects:{project:p=>{assert.equal(p,root);return p;}},
    save:async()=>{},
    herdr:{list:async()=>tasks.map(t=>({pane_id:t.pane,interactive_ready:true,agent_status:'idle'})),prompt:async()=>{}},
    record:async()=>{}
  };
  plane.collaboration=new Collaboration(plane);
  plane.checkpoints=new GitCheckpoints(plane);
  plane.verification=new VerificationRunner(plane,{execute});
  plane.work=new WorkManagement(plane);
  const human=plane.work.human(root);
  const startManaged=async(overrides={})=>{
    const draft=await plane.work.saveDraft(human,{
      requestId:crypto.randomUUID(),
      instructions:'Implement add()',
      participantIds:tasks.map(t=>t.id),
      strategy:'assigned',
      changePolicy:'review',
      kind:'plan',
      management:{method:'kanban',qaLeadId:tasks[1].id,definitionOfDone:'Tests pass'},
      items:[{title:'Fix add',ownerId:tasks[0].id,acceptance:'add(2,3)===5'}],
      ...overrides
    });
    return plane.work.start(human,{planId:draft.id,expectedRevision:draft.revision});
  };
  return {root,git,plane,tasks,human,wBuilder,wQa,startManaged,close:()=>rm(root,{recursive:true,force:true})};
}

test('execution-backed verification gates work_verify_task and invalidates on post-run edits',async()=>{
  const f=await gitFixture();
  try{
    let plan=await f.startManaged({verificationSpec:{command:[process.execPath,'check.mjs'],mode:'host',timeoutMs:15000}});
    const itemId=plan.items[0].id;
    // Agents cannot register or alter verificationSpec.
    await assert.rejects(
      f.plane.work.change(f.tasks[0],{planId:plan.id,itemId,expectedRevision:plan.revision,verificationSpec:{command:['true']}},'update'),
      /Only the project owner/
    );
    await assert.rejects(
      f.plane.work.setVerificationSpec(f.tasks[0],{planId:plan.id,itemId,expectedRevision:plan.revision,verificationSpec:null}),
      /Only the project owner/
    );

    // Move task to needs_review.
    plan=await f.plane.work.change(f.tasks[0],{planId:plan.id,itemId,expectedRevision:plan.revision,status:'in_progress'},'update');
    plan=await f.plane.work.change(f.tasks[0],{planId:plan.id,itemId,expectedRevision:plan.revision,status:'needs_review',note:'Ready for QA'},'update');

    // QA cannot approve without a passing verification run.
    await assert.rejects(
      f.plane.work.verify(f.tasks[1],{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Looks good'}),
      /Execution-backed verification is required/
    );
    // QA cannot pass overrideVerification.
    await assert.rejects(
      f.plane.work.verify(f.tasks[1],{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Looks good',overrideVerification:true,overrideReason:'skip'}),
      /Only the project owner can override/
    );

    // Break builder's code and run verification -> fails (exit 1).
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const add=(a,b)=>a-b;\n');
    const failedRun=await f.plane.verification.run(f.tasks[1],{planId:plan.id,itemId});
    assert.equal(failedRun.passed,false);
    assert.equal(failedRun.exitCode,1);
    assert.match(failedRun.logPreview,/expected 5/);
    await assertPrivate(f.plane.verification.logPath(failedRun.id));

    plan=f.plane.work.detail(f.human,plan.id);
    await assert.rejects(
      f.plane.work.verify(f.tasks[1],{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Trying anyway'}),
      /Execution-backed verification is required/
    );

    // Fix builder's code and run verification -> passes (exit 0) and auto-saves a green checkpoint!
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const add=(a,b)=>a+b;\n');
    const passedRun=await f.plane.verification.run(f.tasks[1],{planId:plan.id,itemId});
    assert.equal(passedRun.passed,true);
    assert.equal(passedRun.exitCode,0);
    assert.match(passedRun.logPreview,/ALL PASS/);
    assert.ok(passedRun.checkpoint&&passedRun.checkpoint.status==='green');

    // Saved log can be read with SHA-256 verification.
    const logPage=await f.plane.verification.readLog(f.tasks[1],{planId:plan.id,itemId,runId:passedRun.id});
    assert.match(logPage.text,/ALL PASS/);
    assert.equal(logPage.logSha256,passedRun.logSha256);

    // Builder tampers with code AFTER green run -> work_verify_task MUST reject!
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const add=(a,b)=>999;\n');
    plan=f.plane.work.detail(f.human,plan.id);
    await assert.rejects(
      f.plane.work.verify(f.tasks[1],{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Tests passed earlier'}),
      /Worktree changed since the last passing verification run/
    );

    // Restore clean passing code and re-run verification -> QA approval now succeeds with executionProof bound!
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const add=(a,b)=>a+b;\n');
    const finalRun=await f.plane.verification.run(f.tasks[1],{planId:plan.id,itemId});
    assert.equal(finalRun.passed,true);
    plan=f.plane.work.detail(f.human,plan.id);
    const verified=await f.plane.work.verify(f.tasks[1],{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Verified against check.mjs'});
    const item=verified.items[0];
    assert.equal(item.status,'done');
    assert.equal(item.verification.executionBacked,true);
    assert.equal(item.verification.executionProof.runId,finalRun.id);
    assert.equal(item.verification.executionProof.logSha256,finalRun.logSha256);
    assert.equal(item.verification.executionProof.worktreeFingerprint,finalRun.worktreeFingerprint);
  }finally{await f.close();}
});

test('human sponsor can override verification gate with an explicit audited reason, and docker mode validates container',async()=>{
  const calls=[];
  const f=await gitFixture({
    execute:async(cmd,cwd,opts)=>{
      calls.push({cmd,cwd,opts});
      return {exitCode:0,signal:null,timedOut:false,truncated:false,durationMs:12,output:'docker ok\n'};
    }
  });
  try{
    let plan=await f.startManaged({verificationSpec:{command:'npm test',mode:'docker',containerId:'abcdef123456'}});
    const itemId=plan.items[0].id;
    plan=await f.plane.work.change(f.tasks[0],{planId:plan.id,itemId,expectedRevision:plan.revision,status:'in_progress'},'update');
    plan=await f.plane.work.change(f.tasks[0],{planId:plan.id,itemId,expectedRevision:plan.revision,status:'needs_review',note:'Done'},'update');

    // Docker run validates container and executes with docker mode.
    const dockerRun=await f.plane.verification.run(f.human,{planId:plan.id,itemId});
    assert.equal(dockerRun.passed,true);
    assert.equal(dockerRun.mode,'docker');
    assert.equal(dockerRun.containerId,'abcdef123456');
    assert.equal(calls.length,1);

    // Mutate worktree so the run is stale; human without override fails, human WITH override + reason succeeds!
    await writeFile(path.join(f.wBuilder.path,'app.mjs'),'export const add=(a,b)=>a+b+0;\n');
    plan=f.plane.work.detail(f.human,plan.id);
    await assert.rejects(
      f.plane.work.verify(f.human,{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Sponsor check'}),
      /Worktree changed/
    );
    await assert.rejects(
      f.plane.work.verify(f.human,{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Sponsor check',overrideVerification:true}),
      /Invalid verification override reason/
    );
    const overridden=await f.plane.work.verify(f.human,{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Cosmetic comment only',overrideVerification:true,overrideReason:'Verified manually on staging'});
    assert.equal(overridden.items[0].status,'done');
    assert.equal(overridden.items[0].verification.executionBacked,false);
    assert.equal(overridden.items[0].verification.override.reason,'Verified manually on staging');
  }finally{await f.close();}
});

test('normalizeVerificationSpec rejects invalid commands, modes, and timeouts',()=>{
  assert.equal(normalizeVerificationSpec(null),null);
  assert.throws(()=>normalizeVerificationSpec({command:''}),/Invalid verification command/);
  assert.throws(()=>normalizeVerificationSpec({command:['npm','test'],mode:'ssh'}),/host or docker/);
  assert.throws(()=>normalizeVerificationSpec({command:['npm','test'],timeoutMs:50}),/timeoutMs/);
  const spec=normalizeVerificationSpec({command:['npm','test'],isolate:true,requireAdversarialQa:true});
  assert.equal(spec.isolate,true);
  assert.equal(spec.requireAdversarialQa,true);
  assert.match(spec.specHash,/^[a-f0-9]{64}$/);
});
