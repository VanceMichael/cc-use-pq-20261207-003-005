import test from 'node:test';
import assert from 'node:assert/strict';
import {actors,closeDate,hold,issue,office,request,reservation,setup,incoming} from './helpers.js';
import {claimFunding,funderReport,fundingView} from '../src/business/funding.js';
import {paymentView} from '../src/business/payments.js';
import {settlementPreview} from '../src/business/settlement.js';
import {claimView} from '../src/report/accounts.js';
import {cashBook} from '../src/report/cash-book.js';
import {audit} from '../src/report/integrity.js';
import {timeline} from '../src/report/timeline.js';

function billing(db:ReturnType<typeof office>){
  db.timezone(closeDate);
  const current=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
  db.write('finance','issue-statement',{id:'apr',station:'east',month:'2026-04',proof:current.proof});
  db.write('finance','dispatch-statement',{statement:'apr',reference:'SO-1'});
  db.write('buyer','receive-statement',{statement:'apr',code:'AC-1'});
}

test('预算与要求分别登记，发放前退出先展示缺口，接手需机构确认',()=>{
  const db=office();
  try {
    reservation(db);
    db.write('air','commit-funding',{id:'fund-air',demand:'need',maxCents:20000,beneficiaryTopUp:false});
    db.write('agent','commit-funding',{id:'fund-agent',demand:'need',maxCents:19150,beneficiaryTopUp:false});
    assert.throws(()=>db.write('planner','commit-funding',{id:'fund-x',demand:'need',maxCents:1,beneficiaryTopUp:false}),/角色/);
    assert.throws(()=>db.write('air','commit-funding',{id:'fund-air',demand:'need',maxCents:1,beneficiaryTopUp:false}),/已存在/);
    const budget=db.journal.read(state=>fundingView(state,actors.finance,'need'));
    assert.equal(budget.totals.committedCents,39150);
    assert.equal(budget.claim,null);
    db.write('air','withdraw-funding',{commitment:'fund-air',note:'航司退出本期分担'});
    const gapView=db.journal.read(state=>fundingView(state,actors.finance,'need'));
    assert.deepEqual(gapView.gaps,[{funder:'air',cents:20000}]);
    assert.throws(()=>issue(db),/缺口 20000 分（退出机构：air 20000 分）/);
    assert.throws(()=>db.write('air','withdraw-funding',{commitment:'fund-air',note:'重复退出'}),/已经退出/);
    assert.throws(()=>db.write('air','withdraw-funding',{commitment:'fund-agent',note:'越权代退'}),/只能退出本机构/);
    db.write('agent2','commit-funding',{id:'fund-agent2',demand:'need',maxCents:20000,beneficiaryTopUp:false});
    const covered=db.journal.read(state=>fundingView(state,actors.finance,'need'));
    assert.deepEqual(covered.gaps,[]);
    issue(db);
    const claim=db.journal.read(state=>claimView(state,actors.buyer,'claim'));
    assert.equal(claim.customer,'cargo');
    assert.equal(claim.dueCents,39150);
    assert.throws(()=>db.write('review','issue-claim',{id:'again',allocation:'hold'}),/待确认/);
    assert.throws(()=>db.write('agent2','commit-funding',{id:'fund-extra',demand:'need',maxCents:1,beneficiaryTopUp:false}),/超过本次应付/);
    const funding=db.journal.read(state=>claimFunding(state,'claim'));
    assert.equal(funding.shares.find(row=>row.funder==='agent2')?.committedCents,20000);
    assert.equal(funding.gapCents,0);
  } finally {db.journal.close();}
});

test('超出承诺的部分经全部有效机构同意才由受益人补齐',()=>{
  const db=office();
  try {
    reservation(db);
    db.write('air','commit-funding',{id:'fund-air',demand:'need',maxCents:20000,beneficiaryTopUp:false});
    db.write('agent','commit-funding',{id:'fund-agent',demand:'need',maxCents:15000,beneficiaryTopUp:true});
    assert.throws(()=>issue(db),/缺口 4150 分/);
    db.write('air','withdraw-funding',{commitment:'fund-air',note:'重新确认'});
    db.write('air','commit-funding',{id:'fund-air2',demand:'need',maxCents:20000,beneficiaryTopUp:true});
    issue(db);
    const funding=db.journal.read(state=>claimFunding(state,'claim'));
    const cargo=funding.shares.find(row=>row.funder==='cargo');
    assert.equal(cargo?.topUpCents,4150);
    assert.equal(cargo?.committedCents,4150);
    assert.equal(funding.gapCents,0);
    const view=db.journal.read(state=>fundingView(state,actors.buyer,'need'));
    assert.equal(view.topUpPermitted,true);
  } finally {db.journal.close();}
});

test('一份凭证两方分担，部分到账后一方退出并退款，按重新确认的未付范围结清',()=>{
  const db=office();
  try {
    reservation(db);
    db.write('air','commit-funding',{id:'fund-air',demand:'need',maxCents:20000,beneficiaryTopUp:false});
    db.write('agent','commit-funding',{id:'fund-agent',demand:'need',maxCents:19150,beneficiaryTopUp:false});
    issue(db);
    billing(db);
    const pay=(id:string,customer:string,bankRef:string,total:number)=>
      db.write('finance','record-payment',{id,statement:'apr',customer,bankRef,day:'2026-05-04',currency:'CNY',
        total,assignments:[{claim:'claim',cents:total}]});
    assert.throws(()=>pay('p-cargo','cargo','BK-1',1000),/其他客户或超过/);
    pay('p-air','air','BK-2',8000);
    assert.throws(()=>pay('p-air2','air','BK-3',12001),/超过/);
    const airLedger=db.journal.read(state=>paymentView(state,{actor:actors.air,at:closeDate},'apr','air'));
    assert.equal(airLedger.charge,20000);
    assert.equal(airLedger.received,8000);
    assert.equal(airLedger.open,12000);
    db.write('air','withdraw-funding',{commitment:'fund-air',note:'航司退出本期分担'});
    let view=db.journal.read(state=>fundingView(state,actors.finance,'need'));
    assert.deepEqual(view.gaps,[{funder:'air',cents:12000}]);
    assert.equal(view.shares.find(row=>row.funder==='air')?.retainedCents,8000);
    assert.equal(view.shares.find(row=>row.funder==='air')?.openCents,0);
    db.write('agent2','commit-funding',{id:'fund-agent2',demand:'need',maxCents:12000,beneficiaryTopUp:false});
    view=db.journal.read(state=>fundingView(state,actors.finance,'need'));
    assert.deepEqual(view.gaps,[]);
    db.write('finance','reverse-payment',{id:'r-air',payment:'p-air',bankRef:'BK-4',day:'2026-05-04',
      reason:'银行退回部分到账',assignments:[{claim:'claim',cents:3000}]});
    const airAfter=db.journal.read(state=>paymentView(state,{actor:actors.air,at:closeDate},'apr','air'));
    assert.equal(airAfter.received,5000);
    assert.equal(airAfter.open,0);
    assert.equal(airAfter.payments[0].total,8000);
    assert.equal(airAfter.adjustments[0].total,3000);
    view=db.journal.read(state=>fundingView(state,actors.finance,'need'));
    assert.deepEqual(view.gaps,[{funder:'air',cents:3000}]);
    db.write('agent2','commit-funding',{id:'fund-agent2b',demand:'need',maxCents:3000,beneficiaryTopUp:false});
    pay('p-agent','agent','BK-5',19150);
    pay('p-agent2','agent2','BK-6',15000);
    const cash=db.journal.read(state=>cashBook(state,actors.finance,'east','2026-04'));
    assert.equal(cash.totals.receivedCents,39150);
    assert.equal(cash.totals.outstandingCents,0);
    const airMonth=db.journal.read(state=>funderReport(state,actors.air,'air','2026-04'));
    assert.equal(airMonth.lines[0].claim,'claim');
    assert.equal(airMonth.lines[0].beneficiary,'cargo');
    assert.equal(airMonth.lines[0].paidCents,5000);
    assert.equal(airMonth.lines[0].openCents,0);
    const agent2Month=db.journal.read(state=>funderReport(state,actors.agent2,'agent2','2026-04'));
    assert.equal(agent2Month.lines[0].committedCents,15000);
    assert.equal(agent2Month.totals.openCents,0);
    assert.throws(()=>db.journal.read(state=>funderReport(state,actors.buyer,'air','2026-04')),/不可见/);
    const claim=db.journal.read(state=>claimView(state,actors.buyer,'claim'));
    assert.equal(claim.dueCents,39150);
    const agentLedger=db.journal.read(state=>paymentView(state,{actor:actors.agent,at:closeDate},'apr','agent'));
    assert.equal(agentLedger.received,19150);
    const report=db.journal.read(state=>audit(state,actors.finance,'east','2026-04'));
    assert.deepEqual(report.errors,[]);
    const history=db.journal.read((state,_version,entries)=>timeline(state,actors.finance,'claim','claim',entries,0));
    assert.ok(history.events.some(row=>row.events.some(e=>e.type==='funding-committed')));
    assert.ok(history.events.some(row=>row.events.some(e=>e.type==='funding-withdrawn')));
  } finally {db.journal.close();}
});

test('全部机构退出后缺口阻止发放，受益人可自行确认承担',()=>{
  const db=office();
  try {
    reservation(db);
    db.write('air','commit-funding',{id:'fund-air',demand:'need',maxCents:39150,beneficiaryTopUp:true});
    db.write('air','withdraw-funding',{commitment:'fund-air',note:'整体退出'});
    assert.throws(()=>issue(db),/缺口 39150 分/);
    db.write('buyer','commit-funding',{id:'fund-cargo',demand:'need',maxCents:39150,beneficiaryTopUp:true});
    issue(db);
    const funding=db.journal.read(state=>claimFunding(state,'claim'));
    assert.equal(funding.shares.find(row=>row.funder==='cargo')?.committedCents,39150);
    assert.equal(funding.gapCents,0);
  } finally {db.journal.close();}
});

test('来源与数量未确认的占用不因补足资金提前发放',()=>{
  const db=office();
  try {
    setup(db);
    incoming(db);
    db.write('buyer','place-demand',request);
    db.write('air','commit-funding',{id:'fund-air',demand:'need',maxCents:39150,beneficiaryTopUp:true});
    assert.throws(()=>db.write('planner','reserve-allocation',hold),/没有已发布额度/);
    db.write('review','check-certificate',{certificate:'cert-lot',outcome:'approve',note:'按磅单核对'});
    assert.throws(()=>db.write('planner','reserve-allocation',hold),/没有已发布额度/);
    db.write('recv','release-batch',{batch:'lot'});
    db.write('planner','reserve-allocation',hold);
    issue(db);
    const funding=db.journal.read(state=>claimFunding(state,'claim'));
    assert.equal(funding.shares.find(row=>row.funder==='air')?.committedCents,39150);
    assert.equal(funding.gapCents,0);
  } finally {db.journal.close();}
});
