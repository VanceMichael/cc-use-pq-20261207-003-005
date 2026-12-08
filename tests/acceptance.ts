import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {AddressInfo} from 'node:net';
import {once} from 'node:events';
import {Journal} from '../src/journal/storage.js';
import {service} from '../src/http/service.js';
import {directory} from '../src/http/auth.js';
import {agreement,batch,certificate,closeDate,firstDate,hold,intake,request,station,tokens} from './helpers.js';

const dir=mkdtempSync(join(tmpdir(),'saf-acceptance-'));
const file=join(dir,'office.sqlite');
const users=directory(JSON.parse(readFileSync('fixtures/operators.json','utf8')));
let session:ReturnType<typeof service>|undefined;
let journal:Journal|undefined;
let register=firstDate;
let origin='';
let next=0;

async function open(){
  journal=new Journal(file,()=>register);
  session=service(journal,users);
  session.listen(0,'127.0.0.1');
  await once(session,'listening');
  origin='http://127.0.0.1:'+(session.address() as AddressInfo).port;
}
async function close(){
  if (session){
    const finished=once(session,'close');
    session.close();
    await finished;
    session=undefined;
  }
  if (journal){
    journal.close();
    journal=undefined;
  }
}

async function get(path:string,identity:string,status=200){
  const req=await fetch(origin+path,{headers:{authorization:'Bearer '+tokens[identity]}});
  const body=await req.json();
  assert.equal(req.status,status,JSON.stringify(body));
  return body as Record<string,any>;
}

async function send(identity:string,name:string,body:unknown,expectedStatus=201,key='write'+(++next)){
  const res=await fetch(origin+'/v1/commands',{
    method:'POST',
    headers:{
      authorization:'Bearer '+tokens[identity],
      'content-type':'application/json',
      'idempotency-key':key
    },
    body:JSON.stringify({name,body})
  });
  const result=await res.json();
  assert.equal(res.status,expectedStatus,JSON.stringify(result));
  return result as Record<string,any>;
}

try {
  await open();
  const publicHealth=await fetch(origin+'/health');
  assert.deepEqual(await publicHealth.json(),{status:'ok',version:0});
  const denied=await fetch(origin+'/v1/batches/lot');
  assert.equal(denied.status,401);
  await send('admin','add-station',station);
  await send('admin','add-agreement',agreement);
  await send('recv','instruct-batch',batch());
  await send('recv','record-intake',intake());
  await send('recv','file-certificate',certificate());
  await send('buyer','place-demand',request);
  const pre=await get('/v1/demands/need/candidates','planner');
  assert.equal(pre.data.availableKg,0);
  await send('planner','reserve-allocation',hold,409);
  await send('review','check-certificate',{certificate:'cert-lot',outcome:'approve',note:'核对实际签收及证明'});
  await send('recv','release-batch',{batch:'lot'});
  const claimed=await send('planner','reserve-allocation',hold,201,'repeatable');
  const same=await send('planner','reserve-allocation',hold,200,'repeatable');
  assert.equal(same.hash,claimed.hash);
  assert.equal(same.repeated,true);
  await send('review','issue-claim',{id:'claim',allocation:'hold'});
  const claim=await get('/v1/claims/claim','buyer');
  assert.equal(claim.data.lines[0].evidenceIndex,'证明 lot');
  assert.equal(claim.data.dueCents,39150);
  await get('/v1/claims/claim','air',403);
  register=closeDate;
  const draft=await get('/v1/settlement-preview/east?month=2026-04','finance');
  await send('finance','issue-statement',{id:'apr',station:'east',month:'2026-04',proof:draft.data.proof});
  await get('/v1/statements/apr','buyer',404);
  await send('finance','dispatch-statement',{statement:'apr',reference:'MSG-1'});
  await send('buyer','receive-statement',{statement:'apr',code:'SIGN-1'});
  const payment={
    id:'payment',statement:'apr',customer:'cargo',bankRef:'BK-1',day:'2026-05-04',
    currency:'CNY',total:18000,assignments:[{claim:'claim',cents:18000}]
  };
  await send('finance','record-payment',payment);
  await close();
  await open();
  const ledger=await get('/v1/statements/apr/payment/cargo','buyer');
  assert.equal(ledger.data.open,21150);
  assert.equal(ledger.data.received,18000);
  assert.equal(ledger.data.payments[0].id,'payment');
  const proof=await get('/v1/statements/apr/evidence','finance');
  assert.equal(proof.data.document.claims[0].fingerprint,proof.data.document.statement.lines[0].proof);
  assert.equal(proof.data.document.sourceBatches[0].intakes[0].ticket,'磅单 lot');
  const findings=await get('/v1/audit/east?month=2026-04','finance');
  assert.deepEqual(findings.data.errors,[]);
  // 五月：一份凭证由合作航司与货主代理两方分担，一次部分到账后一方退出并退款
  register='2026-05-12T08:00:00.000Z';
  await send('recv','instruct-batch',batch('lot-may',{month:'2026-05'}));
  await send('recv','record-intake',intake('lot-may',{day:'2026-05-12'}));
  await send('recv','file-certificate',certificate('lot-may'));
  await send('review','check-certificate',{certificate:'cert-lot-may',outcome:'approve',note:'核对实际签收及证明'});
  await send('recv','release-batch',{batch:'lot-may'});
  await send('buyer','place-demand',{...request,id:'need-may',month:'2026-05'});
  await send('air','commit-funding',{id:'fund-air',demand:'need-may',maxCents:20000,beneficiaryTopUp:false});
  await send('agent','commit-funding',{id:'fund-agent',demand:'need-may',maxCents:19150,beneficiaryTopUp:false});
  const budget=await get('/v1/demands/need-may/funding','finance');
  assert.equal(budget.data.totals.committedCents,39150);
  assert.equal(budget.data.claim,null);
  await send('planner','reserve-allocation',{id:'hold-may',demand:'need-may',items:[{batch:'lot-may',kg:450}]});
  await send('review','issue-claim',{id:'claim-may',allocation:'hold-may'});
  const shared=await get('/v1/claims/claim-may','buyer');
  assert.equal(shared.data.customer,'cargo');
  assert.equal(shared.data.dueCents,39150);
  register='2026-06-04T08:00:00.000Z';
  const draftMay=await get('/v1/settlement-preview/east?month=2026-05','finance');
  await send('finance','issue-statement',{id:'may',station:'east',month:'2026-05',proof:draftMay.data.proof});
  await send('finance','dispatch-statement',{statement:'may',reference:'MSG-2'});
  await send('buyer','receive-statement',{statement:'may',code:'SIGN-2'});
  await send('finance','record-payment',{id:'pay-cargo',statement:'may',customer:'cargo',bankRef:'BK-X1',
    day:'2026-06-04',currency:'CNY',total:1000,assignments:[{claim:'claim-may',cents:1000}]},409);
  await send('finance','record-payment',{id:'pay-air',statement:'may',customer:'air',bankRef:'BK-A1',
    day:'2026-06-04',currency:'CNY',total:8000,assignments:[{claim:'claim-may',cents:8000}]});
  const airLedger=await get('/v1/statements/may/payment/air','air');
  assert.equal(airLedger.data.charge,20000);
  assert.equal(airLedger.data.received,8000);
  assert.equal(airLedger.data.open,12000);
  await send('air','withdraw-funding',{commitment:'fund-air',note:'航司退出本期分担'});
  const gapView=await get('/v1/demands/need-may/funding','finance');
  assert.deepEqual(gapView.data.gaps,[{funder:'air',cents:12000}]);
  await send('agent2','commit-funding',{id:'fund-agent2',demand:'need-may',maxCents:12000,beneficiaryTopUp:false});
  await send('finance','reverse-payment',{id:'ret-air',payment:'pay-air',bankRef:'BK-A2',day:'2026-06-04',
    reason:'银行退回部分到账',assignments:[{claim:'claim-may',cents:3000}]});
  const airAfter=await get('/v1/statements/may/payment/air','finance');
  assert.equal(airAfter.data.received,5000);
  assert.equal(airAfter.data.payments[0].total,8000);
  assert.equal(airAfter.data.adjustments[0].total,3000);
  const gapAfter=await get('/v1/demands/need-may/funding','finance');
  assert.deepEqual(gapAfter.data.gaps,[{funder:'air',cents:3000}]);
  await send('agent2','commit-funding',{id:'fund-agent2b',demand:'need-may',maxCents:3000,beneficiaryTopUp:false});
  await send('finance','record-payment',{id:'pay-agent',statement:'may',customer:'agent',bankRef:'BK-B1',
    day:'2026-06-04',currency:'CNY',total:19150,assignments:[{claim:'claim-may',cents:19150}]});
  await send('finance','record-payment',{id:'pay-agent2',statement:'may',customer:'agent2',bankRef:'BK-C1',
    day:'2026-06-04',currency:'CNY',total:15000,assignments:[{claim:'claim-may',cents:15000}]});
  const airMonth=await get('/v1/funding/air?month=2026-05','air');
  assert.equal(airMonth.data.lines[0].claim,'claim-may');
  assert.equal(airMonth.data.lines[0].beneficiary,'cargo');
  assert.equal(airMonth.data.lines[0].paidCents,5000);
  const agent2Month=await get('/v1/funding/agent2?month=2026-05','agent2');
  assert.equal(agent2Month.data.lines[0].committedCents,15000);
  assert.equal(agent2Month.data.totals.openCents,0);
  await get('/v1/funding/air?month=2026-05','agent2',403);
  await close();
  await open();
  const mayCash=await get('/v1/cash-book/east?month=2026-05','finance');
  assert.equal(mayCash.data.totals.receivedCents,39150);
  assert.equal(mayCash.data.totals.outstandingCents,0);
  const mayAudit=await get('/v1/audit/east?month=2026-05','finance');
  assert.deepEqual(mayAudit.data.errors,[]);
  const reopened=await get('/v1/demands/need-may/funding','agent');
  assert.equal(reopened.data.totals.gapCents,0);
  process.stdout.write(JSON.stringify({
    status:'pass',
    freeBeforeReview:pre.data.availableKg,
    allocated:claim.data.kg,
    receivableAfterRestart:ledger.data.open,
    proof:proof.data.fingerprint,
    sharedClaim:shared.data.id,
    sharedFunders:budget.data.commitments.map((row:{funder:string})=>row.funder),
    airPaidAfterRefund:airAfter.data.received,
    maySettled:mayCash.data.totals.outstandingCents===0
  })+'\n');
} finally {
  await close();
  rmSync(dir,{recursive:true,force:true});
}
