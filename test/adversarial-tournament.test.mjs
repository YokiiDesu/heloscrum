import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {GitAdapter} from '../lib/adapters.mjs';
import {Collaboration} from '../lib/collaboration.mjs';
import {WorkManagement} from '../lib/work-management.mjs';
import {GitCheckpoints} from '../lib/git-checkpoints.mjs';
import {VerificationRunner} from '../lib/verification-runner.mjs';
import {LoopDetector} from '../lib/loop-detector.mjs';
import {AdversarialQA} from '../lib/adversarial-qa.mjs';
import {TournamentManager} from '../lib/tournament.mjs';

async function arenaFixture(){
  const root=await mkdtemp(path.join(os.tmpdir(),'heloscrum-arena-test-'));
  const git=new GitAdapter(root);
  await git.command(root,['init','-b','main']);
  await git.command(root,['config','user.name','Test']);
  await git.command(root,['config','user.email','test@example.com']);
  await writeFile(path.join(root,'parse.mjs'),'export function parseIntSafe(s){return Number(s);}\n');
  await writeFile(path.join(root,'public.test.mjs'),`import assert from 'node:assert/strict';\nimport {parseIntSafe} from './parse.mjs';\nassert.equal(parseIntSafe('42'),42);\nconsole.log('PUBLIC OK');\n`);
  await git.command(root,['add','.']);
  await git.command(root,['commit','-m','init']);

  const w1=await git.create(root,'feat/builder-1');
  const w2=await git.create(root,'feat/builder-2');
  const w3=await git.create(root,'feat/builder-3');
  const wQa=await git.create(root,'feat/qa');
  const tasks=[
    {id:'agent-b1',role:'Builder 1',title:'Builder 1',prompt:'Solve',summary:'B1',project:root,path:w1.path,worktreeId:w1.id,branch:w1.branch,phase:'launched',pane:'pane-1',kind:'codex'},
    {id:'agent-b2',role:'Builder 2',title:'Builder 2',prompt:'Solve',summary:'B2',project:root,path:w2.path,worktreeId:w2.id,branch:w2.branch,phase:'launched',pane:'pane-2',kind:'codex'},
    {id:'agent-b3',role:'Builder 3',title:'Builder 3',prompt:'Solve',summary:'B3',project:root,path:w3.path,worktreeId:w3.id,branch:w3.branch,phase:'launched',pane:'pane-3',kind:'codex'},
    {id:'agent-qa',role:'QA Lead',title:'QA Lead',prompt:'Break edge cases',summary:'QA',project:root,path:wQa.path,worktreeId:wQa.id,branch:wQa.branch,phase:'launched',pane:'pane-4',kind:'codex'}
  ];
  const plane={
    root,git,
    data:{project:root,tasks,events:[]},
    projects:{project:p=>{assert.equal(p,root);return p;}},
    task:(id,p=root)=>{const t=tasks.find(x=>x.id===id&&x.project===p);if(!t)throw Error('not found');return t;},
    save:async()=>{},
    herdr:{list:async()=>tasks.map(t=>({pane_id:t.pane,interactive_ready:true,agent_status:'idle'})),prompt:async()=>{}},
    record:async()=>{}
  };
  plane.collaboration=new Collaboration(plane);
  plane.checkpoints=new GitCheckpoints(plane);
  plane.loopDetector=new LoopDetector(plane);
  plane.adversarial=new AdversarialQA(plane);
  plane.verification=new VerificationRunner(plane);
  plane.tournaments=new TournamentManager(plane);
  plane.work=new WorkManagement(plane);
  const human=plane.work.human(root);
  return {root,git,plane,tasks,human,worktrees:[w1,w2,w3,wQa],close:()=>rm(root,{recursive:true,force:true})};
}

test('adversarial QA isolates edge-case tests outside builder worktree and gates verification',async()=>{
  const f=await arenaFixture();
  try{
    const [b1,,,qa]=f.tasks;
    const draft=await f.plane.work.saveDraft(f.human,{
      requestId:crypto.randomUUID(),
      instructions:'Implement parseIntSafe rejecting empty strings and NaN',
      participantIds:[b1.id,qa.id],
      strategy:'assigned',
      changePolicy:'review',
      kind:'plan',
      management:{method:'kanban',qaLeadId:qa.id,definitionOfDone:'Passes public and adversarial QA tests'},
      verificationSpec:{
        command:[process.execPath,'public.test.mjs'],
        adversarialCommand:[process.execPath,'adversarial.test.mjs'],
        requireAdversarialQa:true,
        mode:'host',
        timeoutMs:15000
      },
      items:[{title:'Harden parseIntSafe',ownerId:b1.id,acceptance:'Rejects empty string and non-integers'}]
    });
    let plan=await f.plane.work.start(f.human,{planId:draft.id,expectedRevision:draft.revision});
    const itemId=plan.items[0].id;
    plan=await f.plane.work.change(b1,{planId:plan.id,itemId,expectedRevision:plan.revision,status:'in_progress'},'update');
    plan=await f.plane.work.change(b1,{planId:plan.id,itemId,expectedRevision:plan.revision,status:'needs_review',note:'Public tests pass'},'update');

    // Public tests pass, but requireAdversarialQa=true blocks approval until QA submits adversarial tests!
    const preAdvRun=await f.plane.verification.run(b1,{planId:plan.id,itemId});
    assert.equal(preAdvRun.passed,true);
    plan=f.plane.work.detail(f.human,plan.id);
    await assert.rejects(
      f.plane.work.verify(qa,{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Public passed'}),
      /requires an independent Adversarial QA test suite/
    );

    // Builder CANNOT submit adversarial tests for their own task!
    await assert.rejects(
      f.plane.adversarial.submit(b1,{planId:plan.id,itemId,expectedRevision:plan.revision,title:'Fake easy test',files:[{path:'adversarial.test.mjs',content:'console.log("ok")'}]}),
      /task owners and contributors cannot author/
    );

    // Independent QA writes an adversarial edge-case test in QA's own worktree and submits it via worktreePaths!
    const advCode=`import assert from 'node:assert/strict';\nimport {parseIntSafe} from './parse.mjs';\nassert.throws(()=>parseIntSafe(''));\nassert.throws(()=>parseIntSafe('12.5'));\nconsole.log('ADVERSARIAL OK');\n`;
    await writeFile(path.join(qa.path,'adversarial.test.mjs'),advCode);
    const submitted=await f.plane.adversarial.submit(qa,{
      planId:plan.id,itemId,expectedRevision:plan.revision,
      title:'Empty string & float rejection',
      rationale:'Number("") silently returns 0 and Number("12.5") is not an integer',
      blindBuilder:true,
      worktreePaths:['adversarial.test.mjs']
    });
    assert.equal(submitted.suite.fileCount,1);

    // Builder cannot read raw adversarial test source when blindBuilder=true; QA can.
    const builderView=await f.plane.adversarial.list(b1,{planId:plan.id,itemId});
    assert.equal(builderView.suites[0].files[0].hidden,true);
    await assert.rejects(f.plane.adversarial.list(b1,{planId:plan.id,itemId,includeContent:true}),/hidden from the task owner/);
    const qaView=await f.plane.adversarial.list(qa,{planId:plan.id,itemId,includeContent:true});
    assert.match(qaView.suites[0].fileContents[0].content,/ADVERSARIAL OK/);

    // Running verification overlays QA's test onto an isolated detached worktree -> FAILS on naive parseIntSafe!
    const failRun=await f.plane.verification.run(qa,{planId:plan.id,itemId});
    assert.equal(failRun.passed,false);
    assert.equal(failRun.isolated,true);
    assert.equal(failRun.adversarialBundleSha256,submitted.suite.bundleSha256);
    // Builder's worktree NEVER received adversarial.test.mjs!
    await assert.rejects(stat(path.join(b1.path,'adversarial.test.mjs')));

    // Builder fixes the implementation without ever modifying QA's tests.
    await writeFile(path.join(b1.path,'parse.mjs'),`export function parseIntSafe(s){\n  if(typeof s!=='string'||!/^-?\\d+$/.test(s.trim()))throw new Error('bad int');\n  return Number.parseInt(s.trim(),10);\n}\n`);
    const passRun=await f.plane.verification.run(qa,{planId:plan.id,itemId});
    assert.equal(passRun.passed,true);
    assert.match(passRun.logPreview,/ADVERSARIAL OK/);

    plan=f.plane.work.detail(f.human,plan.id);
    const verified=await f.plane.work.verify(qa,{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Passed public + adversarial QA suite'});
    assert.equal(verified.items[0].status,'done');
    assert.equal(verified.items[0].verification.executionProof.adversarialBundleSha256,submitted.suite.bundleSha256);
  }finally{await f.close();}
});

test('Best-of-N tournament runs immutable verifier across parallel worktrees and enforces independent winner selection',async()=>{
  const f=await arenaFixture();
  try{
    const [b1,b2,b3,qa]=f.tasks;
    const draft=await f.plane.work.saveDraft(f.human,{
      requestId:crypto.randomUUID(),
      instructions:'Harden parseIntSafe cleanly',
      participantIds:f.tasks.map(t=>t.id),
      strategy:'assigned',
      changePolicy:'review',
      kind:'plan',
      management:{method:'kanban',qaLeadId:qa.id,definitionOfDone:'Best passing worktree wins'},
      verificationSpec:{
        command:[process.execPath,'public.test.mjs'],
        adversarialCommand:[process.execPath,'adversarial.test.mjs'],
        mode:'host',
        timeoutMs:15000
      },
      items:[{title:'Tournament task',ownerId:b1.id,acceptance:'Clean strict integer parser'}]
    });
    let plan=await f.plane.work.start(f.human,{planId:draft.id,expectedRevision:draft.revision});
    const itemId=plan.items[0].id;

    // QA submits adversarial suite first.
    await f.plane.adversarial.submit(qa,{
      planId:plan.id,itemId,expectedRevision:plan.revision,
      title:'Strict integer edge cases',
      files:[{path:'adversarial.test.mjs',content:`import assert from 'node:assert/strict';\nimport {parseIntSafe} from './parse.mjs';\nassert.throws(()=>parseIntSafe(''));\nassert.throws(()=>parseIntSafe('3.14'));\nassert.equal(parseIntSafe('-7'),-7);\n`}]
    });

    // Human creates a 3-entrant tournament across Builder 1, Builder 2, Builder 3.
    let tourney=await f.plane.tournaments.create(f.human,{planId:plan.id,itemId,agentIds:[b1.id,b2.id,b3.id]});
    assert.equal(tourney.entrants.length,3);

    // Entrant 1: broken (still accepts empty string).
    await writeFile(path.join(b1.path,'parse.mjs'),'export function parseIntSafe(s){return Number(s);}\n');
    // Entrant 2: passes, but adds lots of noisy extra lines/files.
    await writeFile(path.join(b2.path,'parse.mjs'),`// verbose impl\n${'// padding\n'.repeat(25)}export function parseIntSafe(s){\n  if(typeof s!=='string'||!/^-?\\d+$/.test(s))throw Error('bad');\n  return Number(s);\n}\n`);
    await writeFile(path.join(b2.path,'helper.mjs'),'export const unused=1;\n');
    // Entrant 3: passes with minimal clean diff!
    await writeFile(path.join(b3.path,'parse.mjs'),`export function parseIntSafe(s){\n  if(typeof s!=='string'||!/^-?\\d+$/.test(s.trim()))throw Error('bad');\n  return Number.parseInt(s.trim(),10);\n}\n`);

    // Run immutable verifier + adversarial suite across all 3 entrants.
    tourney=await f.plane.tournaments.runVerification(qa,{tournamentId:tourney.id});
    const e1=tourney.entrants.find(e=>e.agentId===b1.id);
    const e2=tourney.entrants.find(e=>e.agentId===b2.id);
    const e3=tourney.entrants.find(e=>e.agentId===b3.id);
    assert.equal(e1.passed,false);
    assert.equal(e2.passed,true);
    assert.equal(e3.passed,true);
    assert.ok(e3.diffStats.insertions<e2.diffStats.insertions,'Entrant 3 has cleaner minimal diff');

    // Entrant 3 cannot select themselves!
    await assert.rejects(
      f.plane.tournaments.selectWinner(b3,{tournamentId:tourney.id,entrantId:e3.id,expectedRevision:tourney.revision,expectedFingerprint:e3.worktreeFingerprint,reason:'Pick me'}),
      /not a tournament entrant/
    );
    // QA cannot select failing Entrant 1!
    await assert.rejects(
      f.plane.tournaments.selectWinner(qa,{tournamentId:tourney.id,entrantId:e1.id,expectedRevision:tourney.revision,expectedFingerprint:e1.worktreeFingerprint,reason:'Pick failing'}),
      /must have a current passing verification run/
    );

    // Independent QA selects Entrant 3!
    tourney=await f.plane.tournaments.selectWinner(qa,{
      tournamentId:tourney.id,
      entrantId:e3.id,
      expectedRevision:tourney.revision,
      expectedFingerprint:e3.worktreeFingerprint,
      reason:'Smallest clean passing diff with trim() handling'
    });
    assert.equal(tourney.status,'completed');
    assert.equal(tourney.winner.agentId,b3.id);
    assert.equal(tourney.entrants.find(e=>e.id===e1.id).status,'eliminated');
    assert.equal(tourney.entrants.find(e=>e.id===e2.id).status,'eliminated');
    assert.equal(tourney.entrants.find(e=>e.id===e3.id).status,'winner');

    // Task owner was reassigned to winning Builder 3, so submitting for review and verifying works cleanly!
    plan=f.plane.work.detail(f.human,plan.id);
    assert.equal(plan.items[0].ownerId,b3.id);
    plan=await f.plane.work.change(b3,{planId:plan.id,itemId,expectedRevision:plan.revision,status:'in_progress'},'update');
    plan=await f.plane.work.change(b3,{planId:plan.id,itemId,expectedRevision:plan.revision,status:'needs_review',note:'Tournament winner'},'update');
    const verified=await f.plane.work.verify(qa,{planId:plan.id,itemId,expectedRevision:plan.revision,passed:true,evidence:'Verified winning entrant'});
    assert.equal(verified.items[0].status,'done');
    assert.equal(verified.items[0].verification.executionProof.runId,e3.latestRunId);
  }finally{await f.close();}
});

test('all new MCP tools dispatch through Collaboration and expose correct scopes',async()=>{
  const f=await arenaFixture();
  try{
    const [b1,b2,,qa]=f.tasks;
    const catalog=f.plane.collaboration.rawCatalog(qa).tools.map(t=>t.name);
    for(const tool of ['work_run_verification','work_read_verification_log','work_step_checkpoint','work_checkpoint_list','work_adversarial_submit','work_adversarial_list','work_tournament_status','work_tournament_run','work_tournament_select']){
      assert.ok(catalog.includes(tool),'Missing core MCP tool: '+tool);
    }
    const draft=await f.plane.work.saveDraft(f.human,{
      requestId:crypto.randomUUID(),
      instructions:'MCP dispatch smoke test',
      participantIds:[b1.id,b2.id,qa.id],
      strategy:'assigned',
      changePolicy:'review',
      kind:'plan',
      management:{method:'kanban',qaLeadId:qa.id,definitionOfDone:'Passes'},
      verificationSpec:{command:[process.execPath,'public.test.mjs'],mode:'host',timeoutMs:15000},
      items:[{title:'MCP Task',ownerId:b1.id,acceptance:'Passes public test'}]
    });
    const plan=await f.plane.work.start(f.human,{planId:draft.id,expectedRevision:draft.revision});
    const itemId=plan.items[0].id;

    // Step checkpoint & list via Collaboration MCP dispatch
    const cp=await f.plane.collaboration.call(b1,'work_step_checkpoint',{planId:plan.id,itemId,status:'manual',summary:'Initial check',nextStep:'Run verification'});
    assert.ok(cp.checkpoint.ref.startsWith('refs/heloscrum/checkpoints/'));
    const cpList=await f.plane.collaboration.call(b1,'work_checkpoint_list',{limit:5});
    assert.equal(cpList.checkpoints.length,1);

    // Adversarial submit & list via Collaboration MCP dispatch
    const adv=await f.plane.collaboration.call(qa,'work_adversarial_submit',{planId:plan.id,itemId,expectedRevision:plan.revision,title:'MCP Adv',files:[{path:'adv.test.mjs',content:'console.log("adv");\n'}]});
    assert.equal(adv.suite.fileCount,1);
    const advList=await f.plane.collaboration.call(qa,'work_adversarial_list',{planId:plan.id,itemId});
    assert.equal(advList.suites.length,1);

    // Run verification & read log via Collaboration MCP dispatch
    const run=await f.plane.collaboration.call(qa,'work_run_verification',{planId:plan.id,itemId});
    assert.equal(run.passed,true);
    const log=await f.plane.collaboration.call(qa,'work_read_verification_log',{planId:plan.id,itemId,runId:run.id});
    assert.match(log.text,/PUBLIC OK/);

    // Tournament status/run/select via Collaboration MCP dispatch
    const tourney=await f.plane.tournaments.create(f.human,{planId:plan.id,itemId,agentIds:[b1.id,b2.id]});
    const status=await f.plane.collaboration.call(qa,'work_tournament_status',{tournamentId:tourney.id});
    assert.equal(status.entrants.length,2);
    const ran=await f.plane.collaboration.call(qa,'work_tournament_run',{tournamentId:tourney.id});
    const winner=ran.entrants[0];
    const selected=await f.plane.collaboration.call(qa,'work_tournament_select',{tournamentId:tourney.id,entrantId:winner.id,expectedRevision:ran.revision,expectedFingerprint:winner.worktreeFingerprint,reason:'Clean pass'});
    assert.equal(selected.status,'completed');
  }finally{await f.close();}
});
