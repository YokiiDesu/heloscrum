import {libraryIcon} from './agent-appearance.js';

const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const btn=(action,label,attrs='')=>`<button type="button" data-work="${action}" ${attrs}>${label}</button>`;
const formatCmd=cmd=>Array.isArray(cmd)?cmd.join(' '):String(cmd||'');

export function verificationBadgeHTML(plan,item){
  const spec=item.verificationSpec||plan.verificationSpec||null;
  const run=item.latestVerificationRun||null;
  const advCount=(item.adversarialSuites||[]).length;
  const parts=[];
  if(spec){
    const label=run?(run.passed?`Verified run · exit 0 (${run.durationMs}ms)`:`Failed run · exit ${run.exitCode}`):'Verifier ready (not run)';
    const cls=run?(run.passed?'work-status-done':'work-status-blocked'):'work-status-todo';
    parts.push(`<span class="work-status ${cls}" title="HEAD ${esc(run?.head?.slice(0,10)||'—')} · log ${esc(run?.logSha256?.slice(0,12)||'—')}">${libraryIcon(run?.passed?'shield-check':'terminal',12)} ${esc(label)}</span>`);
  }
  if(advCount){
    parts.push(`<span class="work-status work-status-needs_review" title="Immutable adversarial QA tests attached">${libraryIcon('shield-alert',12)} ${advCount} QA suite${advCount===1?'':'s'}</span>`);
  }
  if(item.tournamentWinner){
    parts.push(`<span class="work-status work-status-done">${libraryIcon('trophy',12)} Winner: ${esc(item.tournamentWinner.label)}</span>`);
  }else if(item.tournamentId){
    parts.push(`<span class="work-status work-status-in_progress">${libraryIcon('trophy',12)} Tournament active</span>`);
  }
  return parts.join('');
}

export function verificationSpecDialog(board,itemId=null){
  const p=board.detail,item=itemId?p.items.find(i=>i.id===itemId):null;
  const spec=item?item.verificationSpec:p.verificationSpec;
  const title=item?`Verification command · ${item.title}`:`Plan verification command · ${p.title}`;
  board.dialogShell(title,`<form class="work-item-form">
    <p class="work-note">Only you (the project owner) can register or change this immutable command. HeloScrum runs it directly from the backend or an attached Docker container and binds exit code + log SHA-256 to the exact Git worktree fingerprint before <code>work_verify_task</code> can pass.</p>
    <label>Command <small>leave empty to clear</small><input name="command" maxlength="2000" value="${esc(formatCmd(spec?.command))}" placeholder="e.g. npm test"></label>
    <div class="work-form-pair">
      <label>Execution mode<select name="mode"><option value="host" ${spec?.mode!=='docker'?'selected':''}>Local worktree (host)</option><option value="docker" ${spec?.mode==='docker'?'selected':''}>Attached Docker container</option></select></label>
      <label>Timeout (ms)<input name="timeoutMs" type="number" min="1000" max="600000" value="${spec?.timeoutMs||120000}"></label>
    </div>
    <label>Docker container ID <small>optional; uses agent’s linked container when blank</small><input name="containerId" maxlength="64" value="${esc(spec?.containerId||'')}" placeholder="12–64 hex container ID"></label>
    <label>Adversarial QA command <small>optional; runs after primary command when adversarial tests are attached</small><input name="adversarialCommand" maxlength="2000" value="${esc(formatCmd(spec?.adversarialCommand))}" placeholder="e.g. node --test test/adversarial*.test.mjs"></label>
    <label><input type="checkbox" name="required" ${spec?.required!==false?'checked':''}> Gate <code>work_verify_task(passed=true)</code> on a passing run for the current worktree</label>
    <label><input type="checkbox" name="isolate" ${spec?.isolate?'checked':''}> Always run in an isolated detached worktree snapshot</label>
    <label><input type="checkbox" name="requireAdversarialQa" ${spec?.requireAdversarialQa?'checked':''}> Require an independent Adversarial QA test suite before approval</label>
    <footer>${btn('close','Cancel')}<button type="submit" class="primary">Save verifier</button></footer>
  </form>`);
  const form=board.dialog.querySelector('form');
  form.addEventListener('submit',e=>{
    e.preventDefault();e.stopPropagation();
    const cmd=form.elements.command.value.trim();
    const advCmd=form.elements.adversarialCommand.value.trim();
    const verificationSpec=cmd?{
      command:cmd,
      mode:form.elements.mode.value,
      containerId:form.elements.containerId.value.trim()||null,
      timeoutMs:Number(form.elements.timeoutMs.value||120000),
      required:form.elements.required.checked,
      isolate:form.elements.isolate.checked,
      requireAdversarialQa:form.elements.requireAdversarialQa.checked,
      ...(advCmd?{adversarialCommand:advCmd}:{})
    }:null;
    board.working(async()=>{
      await board.api('work/verification-spec',{project:board.project.path,planId:p.id,itemId:itemId||undefined,expectedRevision:p.revision,verificationSpec});
      board.closeDialog();
      board.toast(verificationSpec?'Immutable verification command saved':'Verification command cleared',null,{tone:'success'});
      await board.refresh(true);
    }).catch(error=>board.error(error));
  });
}

export async function runVerificationNow(board,itemId){
  const p=board.detail;
  await board.working(async()=>{
    const run=await board.api('work/run-verification',{project:board.project.path,planId:p.id,itemId});
    board.toast(run.passed?`Verification passed (exit 0 · ${run.durationMs}ms)`:`Verification failed (exit ${run.exitCode})`,null,{tone:run.passed?'success':'error'});
    await board.refresh(true);
    return run;
  });
}

export async function verificationLogDialog(board,itemId,runId){
  const p=board.detail;
  const page=await board.api(board.route('verification-log',{planId:p.id,itemId,runId,offset:0,limit:16000}));
  board.dialogShell('Verification run log',`<div class="work-item-form">
    <p class="work-note">Exit code: <strong>${esc(page.exitCode)}</strong> · HEAD <code>${esc(page.head?.slice(0,12))}</code> · Log SHA-256 <code>${esc(page.logSha256?.slice(0,16))}</code></p>
    <pre style="max-height:55vh;overflow:auto;padding:12px;border-radius:8px;background:#11171b;color:#dce5ea;font:12px/1.5 var(--mono);white-space:pre-wrap">${esc(page.text||'(empty output)')}</pre>
    <footer>${btn('close','Close')}</footer>
  </div>`);
}

export async function adversarialDialog(board,itemId){
  const p=board.detail,item=p.items.find(i=>i.id===itemId);
  const data=await board.api(board.route('adversarial',{planId:p.id,itemId,includeContent:'false'}));
  board.dialogShell(`Adversarial QA · ${item.title}`,`<form class="work-item-form">
    <p class="work-note">Adversarial tests are stored outside the builder’s worktree and overlaid onto an isolated detached snapshot during verification. Task owners and contributors cannot submit or edit them.</p>
    ${data.suites.length?`<div class="work-brief-document">${data.suites.map(s=>`<div style="padding:8px 0;border-bottom:1px solid var(--border,#334)"><strong>${esc(s.title)}</strong>${s.id===data.activeSuiteId?' <em>(active)</em>':''}<br><small>By ${esc(s.authorName)} · ${s.fileCount} file(s) · sha256 <code>${esc(s.bundleSha256.slice(0,14))}</code> · ${s.blindBuilder?'blind to builder':'visible'}</small>${s.rationale?`<p>${esc(s.rationale)}</p>`:''}</div>`).join('')}</div>`:'<p class="work-note">No adversarial QA test suites attached yet.</p>'}
    <h4>Submit immutable adversarial test file</h4>
    <label>Suite title<input name="title" required maxlength="160" placeholder="e.g. Boundary & malformed input tests"></label>
    <label>Rationale <small>optional</small><input name="rationale" maxlength="4000" placeholder="What edge cases or shortcuts does this catch?"></label>
    <label>Relative test file path<input name="filePath" required maxlength="500" placeholder="e.g. test/adversarial-edge.test.mjs"></label>
    <label>Test file content<textarea name="content" required rows="8" placeholder="Paste test code…"></textarea></label>
    <label><input type="checkbox" name="blindBuilder" checked> Hide raw test source from the task owner/contributors</label>
    <footer>${btn('close','Close')}<button type="submit" class="primary">Submit adversarial suite</button></footer>
  </form>`);
  const form=board.dialog.querySelector('form');
  form.addEventListener('submit',e=>{
    e.preventDefault();e.stopPropagation();
    board.working(async()=>{
      await board.api('work/adversarial',{
        project:board.project.path,
        planId:p.id,
        itemId,
        expectedRevision:p.revision,
        title:form.elements.title.value,
        rationale:form.elements.rationale.value,
        blindBuilder:form.elements.blindBuilder.checked,
        files:[{path:form.elements.filePath.value,content:form.elements.content.value}]
      });
      board.closeDialog();
      board.toast('Immutable adversarial QA suite attached',null,{tone:'success'});
      await board.refresh(true);
    }).catch(error=>board.error(error));
  });
}

export async function tournamentDialog(board,itemId){
  const p=board.detail,item=p.items.find(i=>i.id===itemId);
  const {tournaments}=await board.api(board.route('tournaments',{planId:p.id}));
  const active=tournaments.find(t=>t.id===item.tournamentId)||tournaments.find(t=>t.itemId===itemId)||null;
  if(!active){
    const agents=board.data.agents||[];
    board.dialogShell(`Start Best-of-N Tournament · ${item.title}`,`<form class="work-item-form">
      <p class="work-note">Race 2–5 isolated agent worktrees on this task against the same immutable verification command (and any adversarial QA suite), compare diff sizes and pass/fail results side-by-side, and select the cleanest passing winner.</p>
      <fieldset class="work-dependencies"><legend>Select 2–5 entrant agents</legend>${agents.map(a=>`<label><input type="checkbox" name="agentIds" value="${esc(a.id)}">${esc(a.role||a.title||a.id)}</label>`).join('')||'<p>Add at least 2 agents first.</p>'}</fieldset>
      <footer>${btn('close','Cancel')}<button type="submit" class="primary" ${agents.length<2?'disabled':''}>Start tournament</button></footer>
    </form>`);
    const form=board.dialog.querySelector('form');
    form.addEventListener('submit',e=>{
      e.preventDefault();e.stopPropagation();
      const agentIds=[...form.querySelectorAll('[name=agentIds]:checked')].map(el=>el.value);
      board.working(async()=>{
        await board.api('work/tournament/create',{project:board.project.path,planId:p.id,itemId,agentIds});
        board.closeDialog();
        board.toast('Best-of-N tournament started',null,{tone:'success'});
        await board.refresh(true);
      }).catch(error=>board.error(error));
    });
    return;
  }

  board.dialogShell(`Best-of-N Tournament · ${active.title}`,`<div class="work-item-form">
    <p class="work-note">Status: <strong>${esc(active.status)}</strong> · Base HEAD <code>${esc(active.baseHead?.slice(0,10))}</code>${active.winner?` · Winner: <strong>${esc(active.winner.label)}</strong> (${esc(active.winner.branch)})`:''}</p>
    <div class="work-brief-document">${active.entrants.map(e=>`<div style="padding:10px 0;border-bottom:1px solid var(--border,#334)">
      <strong>${esc(e.label)}</strong> <code>${esc(e.branch)}</code> · <span>${esc(e.status)}</span>
      <div><small>${e.passed===true?`PASS (exit 0 · ${e.durationMs}ms)`:e.passed===false?`FAIL (exit ${e.exitCode} · ${e.durationMs}ms)`:'Not yet verified'}${e.diffStats?` · ${e.diffStats.filesChanged} files (+${e.diffStats.insertions}/-${e.diffStats.deletions})`:''}${e.loopSeverity?` · loop: ${esc(e.loopSeverity)}`:''}</small></div>
      ${active.status==='active'&&e.worktreeFingerprint?`<button type="button" data-select-entrant="${esc(e.id)}" data-fp="${esc(e.worktreeFingerprint)}" style="margin-top:6px" ${e.passed?'class="primary"':''}>Select winner</button>`:''}
    </div>`).join('')}</div>
    <footer>${btn('close','Close')}${active.status==='active'?'<button type="button" data-run-tournament class="primary">Run verifier on all entrants</button>':''}</footer>
  </div>`);
  board.dialog.querySelector('[data-run-tournament]')?.addEventListener('click',()=>{
    board.working(async()=>{
      await board.api('work/tournament/run',{project:board.project.path,tournamentId:active.id});
      board.toast('Tournament verification finished',null,{tone:'success'});
      await board.refresh(true);
      await tournamentDialog(board,itemId);
    }).catch(error=>board.error(error));
  });
  for(const b of board.dialog.querySelectorAll('[data-select-entrant]')){
    b.addEventListener('click',()=>{
      const reason=window.prompt('Why is this entrant the winner?','Cleanest passing diff')||'';
      if(!reason.trim())return;
      board.working(async()=>{
        await board.api('work/tournament/select',{
          project:board.project.path,
          tournamentId:active.id,
          entrantId:b.dataset.selectEntrant,
          expectedRevision:active.revision,
          expectedFingerprint:b.dataset.fp,
          reason:reason.trim()
        });
        board.closeDialog();
        board.toast('Tournament winner selected',null,{tone:'success'});
        await board.refresh(true);
      }).catch(error=>board.error(error));
    });
  }
}

export async function loopCheckpointsDialog(pack,task){
  const dialog=document.createElement('dialog');
  dialog.className='work-dialog';
  dialog.setAttribute('aria-label',`Checkpoints & Loop Monitor · ${task.role||task.title}`);
  const render=async(evaluateJev=false)=>{
    const status=evaluateJev
      ?await pack.options.api('loop-status/evaluate',{taskId:task.id,project:task.project,allowAutoAlert:false})
      :await pack.options.api(`loop-status?task=${encodeURIComponent(task.id)}&project=${encodeURIComponent(task.project)}`);
    let currentFp=null;
    try{const rev=await pack.options.api(`change-review?worktree=${encodeURIComponent(task.worktreeId)}`);currentFp=rev.fingerprint;}catch{}
    dialog.innerHTML=`<header class="work-dialog-head"><div><span class="eyebrow">LOOP MONITOR & GIT CHECKPOINTS</span><h2>${esc(task.role||task.title)}</h2></div><button type="button" data-close-loop aria-label="Close">×</button></header>
    <div class="work-dialog-body"><div class="work-item-form">
      <p><strong>Status:</strong> ${esc(status.severity)} · <strong>Recommended:</strong> ${esc(status.recommendedAction)} · <strong>Source:</strong> ${esc(status.source)}</p>
      <p class="work-note">Consecutive failures: ${status.signals.consecutiveFailures} · Same-error repeats: ${status.signals.sameErrorRepeats} · File thrash: ${status.signals.thrashCount} · Oscillation: ${status.signals.oscillationDetected?'YES':'no'} · Steps since green: ${status.signals.stepsSinceGreen}</p>
      ${status.reasons.length?`<ul>${status.reasons.map(r=>`<li>${esc(r)}</li>`).join('')}</ul>`:'<p class="work-note">No stuck-loop signals detected.</p>'}
      ${status.jev?`<p class="work-note"><strong>Jev assessment:</strong> ${esc(status.jev.loopState.choice)} (p=${status.jev.loopState.selectedProbability.toFixed(2)}, confidence=${status.jev.loopState.confidence.toFixed(2)}) · Notify coach p=${status.jev.notifyCoach.probability.toFixed(2)}</p>`:''}
      ${status.jevError?`<p class="work-error">${esc(status.jevError)}</p>`:''}
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">
        <button type="button" data-eval-jev>Evaluate with Jev</button>
        <button type="button" data-save-cp>Save manual checkpoint</button>
        <label style="display:inline-flex;align-items:center;gap:6px"><input type="checkbox" data-auto-coach ${status.policy.autoAlertCoach?'checked':''}> Opt-in auto-alert Recovery Coach</label>
      </div>
      <h4>Non-destructive Git Checkpoints (${status.checkpoints.length})</h4>
      <div class="work-brief-document">${status.checkpoints.map(c=>`<div style="padding:8px 0;border-bottom:1px solid var(--border,#334)">
        <strong>#${c.seq} · ${esc(c.status)}</strong> <code>${esc(c.ref)}</code><br>
        <small>${esc(c.summary)} · HEAD ${esc(c.head.slice(0,10))}</small>
        ${currentFp?`<div style="margin-top:4px"><button type="button" data-restore-cp="${esc(c.id)}">Roll back worktree to #${c.seq}</button></div>`:''}
      </div>`).join('')||'<p class="work-note">No checkpoints saved yet. Passing verification runs automatically save green checkpoints.</p>'}</div>
      <p class="work-error" role="status"></p>
    </div></div>`;
    dialog.querySelector('[data-close-loop]')?.addEventListener('click',()=>{dialog.close();dialog.remove();});
    dialog.querySelector('[data-eval-jev]')?.addEventListener('click',()=>render(true).catch(e=>{dialog.querySelector('.work-error').textContent=e.message;}));
    dialog.querySelector('[data-save-cp]')?.addEventListener('click',async()=>{
      try{await pack.options.api('checkpoints',{taskId:task.id,project:task.project,status:'manual',summary:'Manual checkpoint from UI'});pack.options.toast('Git ref checkpoint saved');await render(false);}
      catch(e){dialog.querySelector('.work-error').textContent=e.message;}
    });
    dialog.querySelector('[data-auto-coach]')?.addEventListener('change',async e=>{
      try{await pack.options.api('loop-policy',{project:task.project,autoAlertCoach:e.target.checked});pack.options.toast(e.target.checked?'Recovery Coach auto-alert enabled':'Recovery Coach auto-alert disabled');}
      catch(err){dialog.querySelector('.work-error').textContent=err.message;}
    });
    for(const b of dialog.querySelectorAll('[data-restore-cp]')){
      b.addEventListener('click',async()=>{
        if(!window.confirm('Roll back this worktree to the selected checkpoint? A pre-rollback safety snapshot will be saved first, and branch HEAD will not move.'))return;
        try{
          await pack.options.api('checkpoints/restore',{taskId:task.id,project:task.project,checkpointId:b.dataset.restoreCp,expectedFingerprint:currentFp});
          pack.options.toast('Worktree rolled back cleanly (safety checkpoint saved)');
          await render(false);
        }catch(err){dialog.querySelector('.work-error').textContent=err.message;}
      });
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener('cancel',()=>{dialog.remove();});
  await render(false);
}
