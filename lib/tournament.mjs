import {randomUUID} from 'node:crypto';
import {assert,string} from './adapters.mjs';
import {ChangeReviews} from './change-reviews.mjs';
import {isPlanReviewer} from './work-methods.mjs';

const now=()=>new Date().toISOString();
const schema=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const id={type:'string'};

export const TOURNAMENT_TOOLS=[
  {
    name:'work_tournament_status',
    description:'Inspect a Parallel Best-of-N tournament: entrant worktrees, immutable verification results, diff stats against baseHead, loop status, and selected winner.',
    inputSchema:schema({tournamentId:id,planId:id}),
    annotations:{readOnlyHint:true}
  },
  {
    name:'work_tournament_run',
    description:'Run the immutable human-registered verification command (and any active adversarial QA suite) across all entrants (or one entrantId) in a Best-of-N tournament.',
    inputSchema:schema({tournamentId:id,entrantId:id},['tournamentId'])
  },
  {
    name:'work_tournament_select',
    description:'Select the winning entrant of a Best-of-N tournament. Only an independent reviewer (not an entrant) or the project owner may select. Requires the winning entrant’s current worktree fingerprint and a passing verification run when configured.',
    inputSchema:schema({
      tournamentId:id,
      entrantId:id,
      expectedRevision:{type:'integer',minimum:1},
      expectedFingerprint:{type:'string'},
      reason:{type:'string',maxLength:4000},
      assignWinnerToTask:{type:'boolean'}
    },['tournamentId','entrantId','expectedRevision','expectedFingerprint','reason'])
  }
];

async function diffStats(git,worktreePath,baseHead){
  let filesChanged=0,insertions=0,deletions=0;
  try{
    const out=await git.command(worktreePath,['diff','--numstat',baseHead]);
    for(const line of out.trim().split('\n').filter(Boolean)){
      const [ins,del]=line.split('\t');
      filesChanged++;
      if(ins!=='-')insertions+=Number(ins)||0;
      if(del!=='-')deletions+=Number(del)||0;
    }
    const status=await git.status(worktreePath);
    const untracked=status.filter(f=>f.untracked).length;
    filesChanged+=untracked;
    return {filesChanged,insertions,deletions,untracked};
  }catch{
    return {filesChanged:0,insertions:0,deletions:0,untracked:0};
  }
}

export class TournamentManager {
  constructor(plane,{reviews}={}){
    this.plane=plane;
    this.reviews=reviews||new ChangeReviews(plane);
    plane.data.tournaments||=[];
    this.queue=Promise.resolve();
  }
  serial(fn){const pending=this.queue.catch(()=>{}).then(fn);this.queue=pending;return pending;}
  list(actor,planId=null){
    const project=actor.project;
    return (this.plane.data.tournaments||[])
      .filter(t=>t.project===project&&(!planId||t.planId===planId)&&(actor.human||this.canView(actor,t)))
      .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  canView(actor,tournament){
    if(actor.human)return true;
    try{this.plane.work.available(actor,tournament.planId);return true;}catch{return false;}
  }
  get(actor,tournamentId){
    const t=(this.plane.data.tournaments||[]).find(x=>x.id===tournamentId&&x.project===actor.project);
    assert(t&&this.canView(actor,t),'Tournament not found or unavailable',404);
    return structuredClone(t);
  }
  async create(actor,input){
    assert(actor?.human,'Only the project owner can start a Best-of-N tournament',403);
    return this.serial(async()=>{
      const plan=this.plane.work.available(actor,input.planId);
      assert(['draft','active'].includes(plan.status),'Restore the plan before creating a tournament',409);
      const item=plan.items.find(i=>i.id===input.itemId);
      assert(item,'Task not found in this plan',404);
      const title=input.title?string(input.title,'tournament title',160):`Tournament · ${item.title}`.slice(0,160);
      assert(this.plane.git,'Git adapter is required for Best-of-N worktree tournaments',503);
      const baseHead=(await this.plane.git.command(plan.project,['rev-parse','--verify','HEAD'])).trim();
      const entrants=[];
      const seenWorktrees=new Set();

      // Mode 1: use existing project agents (each on its own isolated worktree).
      if(Array.isArray(input.agentIds)&&input.agentIds.length){
        assert(input.agentIds.length>=2&&input.agentIds.length<=5,'Choose 2–5 distinct agents for a tournament');
        assert(new Set(input.agentIds).size===input.agentIds.length,'Entrant agents must be distinct');
        for(const agentId of input.agentIds){
          const agent=this.plane.data.tasks.find(t=>t.id===agentId&&t.project===plan.project&&!t.archivedAt&&!t.trashedAt);
          assert(agent&&agent.worktreeId,'Each tournament entrant must be an active agent with an isolated worktree',409);
          assert(!seenWorktrees.has(agent.worktreeId),'Each tournament entrant must have a distinct worktree',409);
          seenWorktrees.add(agent.worktreeId);
          entrants.push({
            id:randomUUID(),
            label:agent.role||agent.title,
            agentId:agent.id,
            branch:agent.branch,
            worktreeId:agent.worktreeId,
            path:agent.path,
            status:'active',
            latestRunId:null,
            passed:null,
            exitCode:null,
            durationMs:null,
            head:baseHead,
            worktreeFingerprint:null,
            diffStats:null,
            checkpointCount:0,
            loopSeverity:null
          });
        }
      }else if(Number.isInteger(input.worktreeCount)){
        // Mode 2: spawn N fresh isolated git worktrees directly (for headless/scripted or manual assignment).
        assert(input.worktreeCount>=2&&input.worktreeCount<=5,'Spawn 2–5 isolated tournament worktrees');
        const slug=randomUUID().slice(0,8);
        for(let i=1;i<=input.worktreeCount;i++){
          const branch=`tournament/${slug}/entrant-${i}`;
          const w=await this.plane.git.create(plan.project,branch);
          entrants.push({
            id:randomUUID(),
            label:`Entrant ${i}`,
            agentId:null,
            branch:w.branch,
            worktreeId:w.id,
            path:w.path,
            status:'active',
            latestRunId:null,
            passed:null,
            exitCode:null,
            durationMs:null,
            head:baseHead,
            worktreeFingerprint:null,
            diffStats:null,
            checkpointCount:0,
            loopSeverity:null
          });
        }
      }else{
        assert(false,'Supply 2–5 agentIds or worktreeCount (2–5) to create a tournament');
      }

      const tournament={
        id:randomUUID(),
        revision:1,
        project:plan.project,
        planId:plan.id,
        itemId:item.id,
        title,
        status:'active',
        baseHead,
        entrants,
        winner:null,
        createdBy:actor.id,
        createdAt:now(),
        updatedAt:now()
      };
      this.plane.data.tournaments.push(tournament);
      // Link tournamentId onto the plan item cleanly.
      await this.plane.work.serial(async()=>{
        const old=this.plane.work.available(actor,plan.id);
        const updated=structuredClone(old);
        const targetItem=updated.items.find(i=>i.id===item.id);
        if(targetItem){
          targetItem.tournamentId=tournament.id;
          targetItem.updatedAt=now();
          updated.revision++;
          this.plane.work.event(updated,actor,'Tournament started',`${title} (${entrants.length} entrants: ${entrants.map(e=>e.label).join(', ')})`);
          await this.plane.work.store(updated,old);
        }
      });
      await this.plane.record('Best-of-N tournament created',`${title} · ${entrants.length} worktrees`,plan.project);
      return structuredClone(tournament);
    });
  }
  async runVerification(actor,{tournamentId,entrantId}={}){
    const current=this.get(actor,tournamentId);
    assert(current.status==='active','Tournament is already completed',409);
    assert(this.plane.verification,'Execution-backed verification runner is unavailable',503);
    const targets=entrantId
      ?current.entrants.filter(e=>e.id===entrantId)
      :current.entrants.filter(e=>e.status==='active');
    assert(targets.length>0,'No matching active tournament entrant found',404);

    const results=[];
    for(const entrant of targets){
      const run=await this.plane.verification.run(actor,{
        planId:current.planId,
        itemId:current.itemId,
        worktreeId:entrant.worktreeId,
        agentId:entrant.agentId||undefined
      });
      const stats=await diffStats(this.plane.git,entrant.path,current.baseHead);
      const checkpoints=entrant.agentId&&this.plane.checkpoints?this.plane.checkpoints.list(entrant.agentId,current.project).length:0;
      results.push({entrantId:entrant.id,run,stats,checkpoints});
    }

    return this.serial(async()=>{
      const stored=this.plane.data.tournaments.find(t=>t.id===tournamentId);
      assert(stored,'Tournament not found',404);
      for(const {entrantId:eid,run,stats,checkpoints} of results){
        const e=stored.entrants.find(x=>x.id===eid);
        if(!e)continue;
        e.latestRunId=run.id;
        e.passed=run.passed;
        e.exitCode=run.exitCode;
        e.durationMs=run.durationMs;
        e.head=run.head;
        e.worktreeFingerprint=run.worktreeFingerprint;
        e.specHash=run.specHash;
        e.adversarialBundleSha256=run.adversarialBundleSha256||null;
        e.logSha256=run.logSha256;
        e.diffStats=stats;
        e.checkpointCount=checkpoints;
        e.loopSeverity=run.loopStatus?.severity||null;
        e.lastVerifiedAt=run.at;
      }
      stored.revision++;
      stored.updatedAt=now();
      await this.plane.save();
      return structuredClone(stored);
    });
  }
  async selectWinner(actor,{tournamentId,entrantId,expectedRevision,expectedFingerprint,reason,assignWinnerToTask=true,overrideVerification=false,overrideReason}={}){
    return this.serial(async()=>{
      const stored=this.plane.data.tournaments.find(t=>t.id===tournamentId&&t.project===actor.project);
      assert(stored&&this.canView(actor,stored),'Tournament not found or unavailable',404);
      assert(stored.status==='active','Tournament winner has already been selected',409);
      assert(Number.isInteger(expectedRevision)&&expectedRevision===stored.revision,'Tournament changed. Refresh before selecting a winner.',409);
      const plan=this.plane.work.available(actor,stored.planId);
      const item=plan.items.find(i=>i.id===stored.itemId);
      assert(item,'Tournament task not found',404);
      assert(actor.human||(isPlanReviewer(plan,actor)&&!stored.entrants.some(e=>e.agentId===actor.id)),'Only the project owner or an independent reviewer (not a tournament entrant) can select a winner',403);
      assert(actor.human||!overrideVerification,'Only the project owner can override tournament verification',403);

      const entrant=stored.entrants.find(e=>e.id===entrantId);
      assert(entrant,'Tournament entrant not found',404);
      const cleanReason=string(reason,'selection reason',4000);
      assert(typeof expectedFingerprint==='string'&&/^[a-f0-9]{64}$/.test(expectedFingerprint),'Inspect the winning entrant worktree fingerprint before selecting');
      const live=await this.reviews.fingerprint(stored.project,entrant.worktreeId);
      assert(live.fingerprint===expectedFingerprint,'Winning entrant worktree changed since review. Re-run verification and refresh.',409);

      const spec=this.plane.verification?.effectiveSpec(plan,item)||null;
      const activeAdv=this.plane.adversarial?.activeSuite(plan,item)||null;
      const mustPass=Boolean((spec&&spec.required!==false)||activeAdv);
      let override=null;
      if(mustPass){
        const validRun=entrant.passed===true
          &&entrant.worktreeFingerprint===live.fingerprint
          &&entrant.head===live.head
          &&(!spec||entrant.specHash===spec.specHash)
          &&(!activeAdv||entrant.adversarialBundleSha256===activeAdv.bundleSha256);
        if(!validRun){
          if(actor.human&&overrideVerification===true){
            override={by:actor.id,reason:string(overrideReason,'override reason',2000),at:now()};
          }else{
            assert(false,'Selected tournament entrant must have a current passing verification run matching its live worktree fingerprint (and active adversarial QA suite). Run work_tournament_run first.',409);
          }
        }
      }

      for(const e of stored.entrants){
        e.status=e.id===entrant.id?'winner':'eliminated';
      }
      stored.status='completed';
      stored.winner={
        entrantId:entrant.id,
        label:entrant.label,
        agentId:entrant.agentId,
        branch:entrant.branch,
        worktreeId:entrant.worktreeId,
        head:live.head,
        worktreeFingerprint:live.fingerprint,
        runId:entrant.latestRunId||null,
        logSha256:entrant.logSha256||null,
        reason:cleanReason,
        ...(override?{override}:{}),
        selectedBy:actor.id,
        selectedByName:actor.role||actor.title||'You',
        at:now()
      };
      stored.revision++;
      stored.updatedAt=now();

      await this.plane.work.serial(async()=>{
        const old=this.plane.work.available(actor,stored.planId);
        const updated=structuredClone(old);
        const targetItem=updated.items.find(i=>i.id===stored.itemId);
        if(targetItem){
          if(assignWinnerToTask&&entrant.agentId&&updated.participantIds.includes(entrant.agentId)){
            targetItem.ownerId=entrant.agentId;
          }
          targetItem.tournamentWinner=stored.winner;
          targetItem.updatedAt=now();
          updated.revision++;
          this.plane.work.event(updated,actor,'Tournament winner selected',`${targetItem.title} · Winner: ${entrant.label} (${entrant.branch}, HEAD ${live.head.slice(0,10)}) · ${cleanReason}`);
          await this.plane.work.store(updated,old);
        }
      });
      await this.plane.save();
      await this.plane.record('Tournament winner selected',`${stored.title} → ${entrant.label} (${entrant.branch})`,stored.project);
      return structuredClone(stored);
    });
  }
  async call(actor,name,input={}){
    if(name==='work_tournament_status'){
      if(input.tournamentId)return this.get(actor,input.tournamentId);
      return {tournaments:this.list(actor,input.planId||null)};
    }
    if(name==='work_tournament_run')return this.runVerification(actor,input);
    if(name==='work_tournament_select')return this.selectWinner(actor,input);
    assert(false,'Unknown tournament tool',404);
  }
}
