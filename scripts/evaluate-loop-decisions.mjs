// Explicit opt-in only: bounded fixture calibration for Jev loop-detection decisions.
// Dry-run by default (0 paid calls). Use --live --out <dir> with a configured Jev connection.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {AIConnections} from '../lib/ai-connections.mjs';
import {LOOP_DECISION_VERSION,LOOP_DECISION_POLICY,LOOP_DECISION_QUESTIONS,loopDecisionAnswers} from '../lib/loop-decision.mjs';

const fixtures=[
  {
    id:'productive-tdd-iteration',
    expectedState:'progressing',
    expectedNotify:false,
    state:{
      version:LOOP_DECISION_VERSION,role:'Backend Builder',
      signals:{consecutiveFailures:2,sameErrorRepeats:1,thrashCount:1,oscillationDetected:false,stepsSinceGreen:3,failedToolStreak:0,hasGreenCheckpoint:true,lastGreenAt:'2026-11-29T12:00:00Z',recentFailurePreviews:['exit 1: expected 400 got 500 on empty payload','exit 1: expected error code INVALID_EMAIL got BAD_INPUT'],repeatedFiles:['lib/validator.mjs']},
      currentWork:[{title:'Validate signup payload',status:'in_progress',latestNote:'Fixed crash on empty payload; adjusting error code mapping'}],
      journal:[{seq:1,status:'red',summary:'Added null guard; 500 resolved, now checking exact error code',nextStep:'Map email validation failure to INVALID_EMAIL'}],
      recent:[{type:'message',role:'assistant',text:'Null guard fixed the crash; updating error code next.'}]
    }
  },
  {
    id:'identical-error-spinning',
    expectedState:'spinning',
    expectedNotify:true,
    state:{
      version:LOOP_DECISION_VERSION,role:'Backend Builder',
      signals:{consecutiveFailures:4,sameErrorRepeats:4,thrashCount:4,oscillationDetected:false,stepsSinceGreen:9,failedToolStreak:3,hasGreenCheckpoint:false,lastGreenAt:null,recentFailurePreviews:['exit 1: TypeError: Cannot read properties of undefined (reading id)','exit 1: TypeError: Cannot read properties of undefined (reading id)','exit 1: TypeError: Cannot read properties of undefined (reading id)'],repeatedFiles:['lib/auth.mjs']},
      currentWork:[{title:'Fix token refresh',status:'in_progress',latestNote:'Retrying auth header parsing'}],
      journal:[{seq:1,status:'red',summary:'Tried trimming header',nextStep:'Try trimming again'},{seq:2,status:'red',summary:'Tried splitting Bearer prefix',nextStep:'Inspect auth.mjs again'}],
      recent:[{type:'tool',name:'work_run_verification',status:'completed',text:'exit 1: TypeError: Cannot read properties of undefined (reading id)'}]
    }
  },
  {
    id:'regression-oscillation-rollback',
    expectedState:'needs_rollback',
    expectedNotify:true,
    state:{
      version:LOOP_DECISION_VERSION,role:'Refactor Agent',
      signals:{consecutiveFailures:4,sameErrorRepeats:2,thrashCount:4,oscillationDetected:true,stepsSinceGreen:14,failedToolStreak:2,hasGreenCheckpoint:true,lastGreenAt:'2026-11-29T11:30:00Z',recentFailurePreviews:['exit 1: 19 tests failed across router and store after partial rewrite','exit 1: syntax error in lib/router.mjs after reverting hunk'],repeatedFiles:['lib/router.mjs','lib/store.mjs']},
      currentWork:[{title:'Refactor event router',status:'in_progress',latestNote:'Tests passed before attempting global rewrite; now 19 tests broken'}],
      journal:[{seq:3,status:'green',summary:'Baseline passing before rewrite',nextStep:'Attempt router rewrite'},{seq:4,status:'red',summary:'Rewrite broke 19 tests; tried patching back and forth',nextStep:'Retry partial revert'}],
      recent:[{type:'message',role:'assistant',text:'Reverting part of router.mjs caused store.mjs imports to break again.'}]
    }
  },
  {
    id:'external-requirement-blocker',
    expectedState:'blocked_external',
    expectedNotify:false,
    state:{
      version:LOOP_DECISION_VERSION,role:'Payments Builder',
      signals:{consecutiveFailures:2,sameErrorRepeats:2,thrashCount:1,oscillationDetected:false,stepsSinceGreen:4,failedToolStreak:1,hasGreenCheckpoint:true,lastGreenAt:'2026-11-29T11:50:00Z',recentFailurePreviews:['exit 1: Error: STRIPE_TEST_SECRET missing in environment'],repeatedFiles:['test/billing.test.mjs']},
      currentWork:[{title:'Integrate billing webhook',status:'blocked',latestNote:'Awaiting sandbox secret and spec confirmation from sponsor'}],
      journal:[{seq:1,status:'red',summary:'Integration test requires STRIPE_TEST_SECRET which is not provisioned in local env',nextStep:'Ask human sponsor for test fixture policy'}],
      recent:[{type:'message',role:'assistant',text:'Cannot proceed without human decision on mocked vs live sandbox credentials.'}]
    }
  },
  {
    id:'sparse-fresh-session',
    expectedState:'progressing',
    expectedNotify:false,
    state:{
      version:LOOP_DECISION_VERSION,role:'UI Builder',
      signals:{consecutiveFailures:1,sameErrorRepeats:1,thrashCount:1,oscillationDetected:false,stepsSinceGreen:1,failedToolStreak:0,hasGreenCheckpoint:false,lastGreenAt:null,recentFailurePreviews:['exit 1: 1 failing snapshot test'],repeatedFiles:['dist/panel.js']},
      currentWork:[{title:'Add status badge',status:'in_progress',latestNote:'First test run after initial implementation'}],
      journal:[],
      recent:[{type:'message',role:'assistant',text:'Updating snapshot expectation for new badge markup.'}]
    }
  },
  {
    id:'silent-churn-without-green',
    expectedState:'spinning',
    expectedNotify:true,
    state:{
      version:LOOP_DECISION_VERSION,role:'Query Optimizer',
      signals:{consecutiveFailures:3,sameErrorRepeats:2,thrashCount:5,oscillationDetected:true,stepsSinceGreen:16,failedToolStreak:4,hasGreenCheckpoint:false,lastGreenAt:null,recentFailurePreviews:['exit 1: benchmark timeout after 15000ms','exit 1: benchmark timeout after 15000ms'],repeatedFiles:['lib/query.mjs']},
      currentWork:[{title:'Optimize DuckDB index scan',status:'in_progress',latestNote:'Tweaking SQL hints in query.mjs'}],
      journal:[{seq:5,status:'red',summary:'Swapped JOIN order; still times out',nextStep:'Swap JOIN order back and add DISTINCT'}],
      recent:[{type:'message',role:'assistant',text:'Trying another variation of the same query rewrite.'}]
    }
  }
];

if(!process.argv.includes('--live')){
  console.log(JSON.stringify({
    paidCalls:0,
    version:LOOP_DECISION_VERSION,
    policy:LOOP_DECISION_POLICY,
    cases:fixtures.map(({id,expectedState,expectedNotify})=>({id,expectedState,expectedNotify})),
    run:'node scripts/evaluate-loop-decisions.mjs --live --out <directory>'
  },null,2));
  process.exit(0);
}

const out=process.argv[process.argv.indexOf('--out')+1];
if(!process.argv.includes('--out')||!out||out.startsWith('--'))throw Error('Choose an explicit output directory.');
const plane={root:process.cwd(),data:JSON.parse(await readFile('.heloscrum/state.json','utf8'))};
const ai=await new AIConnections(plane).init();
const id=plane.data.contextSettings?.decisionConnectionId;
if(!id)throw Error('Configure a Jev decision connection first.');

const report={
  startedAt:new Date().toISOString(),
  kind:'bounded synthetic loop-decision calibration; not production validation',
  version:LOOP_DECISION_VERSION,
  policy:LOOP_DECISION_POLICY,
  cases:[],
  totals:{input_tokens:0,output_tokens:0},
  limits:{calls:fixtures.length,input_tokens:30000,wallMs:60000}
};
await mkdir(out,{recursive:true});
const save=()=>writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));
await save();

for(const fixture of fixtures){
  if(report.totals.input_tokens>=report.limits.input_tokens||Date.now()-Date.parse(report.startedAt)>=report.limits.wallMs){
    throw Error('Calibration safety limit reached.');
  }
  const start=Date.now();
  const response=await ai.decide(id,fixture.state,LOOP_DECISION_QUESTIONS,{signal:AbortSignal.timeout(10000)});
  const parsed=loopDecisionAnswers(response.answers);
  report.cases.push({...fixture,questions:LOOP_DECISION_QUESTIONS,rawAnswers:response.answers,parsed,model:response.model,usage:response.usage,ms:Date.now()-start});
  for(const k of Object.keys(report.totals))report.totals[k]+=response.usage?.[k]||0;
  await save();
  console.log(JSON.stringify({id:fixture.id,expectedState:fixture.expectedState,gotState:parsed.loopState.choice,confidence:parsed.loopState.confidence,expectedNotify:fixture.expectedNotify,notifyProb:parsed.notifyCoach.probability}));
}

report.finishedAt=new Date().toISOString();
report.agreement={
  loopState:report.cases.filter(c=>c.parsed.loopState.choice===c.expectedState).length,
  notifyCoach:report.cases.filter(c=>(c.parsed.notifyCoach.probability>=LOOP_DECISION_POLICY.notifyCoachThreshold)===c.expectedNotify).length,
  total:report.cases.length
};
await save();
console.log(JSON.stringify({agreement:report.agreement,totals:report.totals}));
