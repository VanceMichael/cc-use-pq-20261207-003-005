import {Fault,absent,fields,integer,label,ordered,present,product,ref,requireValue,sum} from '../core/input.js';
import {permissions} from './directory.js';
import type {Actor,Claim,Context,Event,FundingCommitment,FundingEntry,State} from './model.js';

export function commitmentsOf(state:State,demand:string){
  return [...state.funding.values()].filter(entry=>entry.commitment.demand===demand)
    .sort((a,b)=>ordered(a.commitment.confirmedAt,b.commitment.confirmedAt)||ordered(a.commitment.id,b.commitment.id));
}

function paidByClaim(state:State,claim:string){
  const paid=new Map<string,number>();
  const add=(funder:string,cents:number)=>{
    paid.set(funder,sum([paid.get(funder)??0,cents],'机构到账累计'));
  };
  for (const payment of state.payments.values()){
    const cents=sum(payment.assignments.filter(x=>x.claim===claim).map(x=>x.cents),'到账分配');
    if (cents>0) add(payment.customer,cents);
  }
  for (const adjustment of state.paymentAdjustments.values()){
    const original=present(state.payments,adjustment.payment);
    const cents=sum(adjustment.assignments.filter(x=>x.claim===claim).map(x=>x.cents),'退回分配');
    if (cents>0) add(original.customer,-cents);
  }
  return paid;
}

export interface FundingShare {
  funder:string;
  committedCents:number;
  retainedCents:number;
  topUpCents:number;
  paidCents:number;
  openCents:number;
}
interface Split {
  funded:boolean;
  topUpPermitted:boolean;
  shares:FundingShare[];
  gapCents:number;
}

function topUpAllowed(entries:FundingEntry[]){
  const active=entries.filter(entry=>!entry.withdrawn);
  return active.length>0&&active.every(entry=>entry.commitment.beneficiaryTopUp);
}

function splitFor(claim:Claim,entries:FundingEntry[],paid:ReadonlyMap<string,number>):Split{
  const funded=entries.length>0;
  const active=entries.filter(entry=>!entry.withdrawn);
  const topUpPermitted=funded&&topUpAllowed(entries);
  const funders=[...new Set([...entries.map(entry=>entry.commitment.funder),...paid.keys()])];
  if (!funders.includes(claim.customer)&&(!funded||topUpPermitted)) funders.push(claim.customer);
  const shares=funders.sort(ordered).map(funder=>{
    const committed=sum(active.filter(entry=>entry.commitment.funder===funder)
      .map(entry=>entry.commitment.maxCents),'有效承诺合计');
    const withdrawnCap=sum(entries.filter(entry=>entry.withdrawn&&entry.commitment.funder===funder)
      .map(entry=>entry.commitment.maxCents),'退出承诺合计');
    const paidCents=paid.get(funder)??0;
    const retainedCents=Math.min(paidCents,withdrawnCap);
    const committedCents=funded?committed+retainedCents:(funder===claim.customer?claim.dueCents:0);
    return {funder,committedCents,retainedCents,topUpCents:0,paidCents,openCents:committedCents-paidCents};
  });
  if (funded&&topUpPermitted){
    const remainder=claim.dueCents-sum(shares.map(row=>row.committedCents),'承担合计');
    const row=shares.find(x=>x.funder===claim.customer)!;
    row.topUpCents=Math.max(0,remainder);
    row.committedCents+=row.topUpCents;
    row.openCents+=row.topUpCents;
  }
  const gapCents=claim.dueCents-sum(shares.map(row=>row.committedCents),'承担合计');
  return {funded,topUpPermitted,shares,gapCents};
}

export function claimFunding(state:State,claimId:string){
  const claim=present(state.claims,claimId);
  const entries=commitmentsOf(state,claim.demand);
  const split=splitFor(claim,entries,paidByClaim(state,claimId));
  requireValue(split.gapCents>=0&&split.shares.every(row=>row.openCents>=0),
    'funding-balance','承担份额与到账不匹配',500);
  const firstExit=new Map<string,number>();
  for (const entry of entries){
    if (!entry.withdrawn) continue;
    const funder=entry.commitment.funder;
    const at=entry.withdrawn.sequence;
    if (!firstExit.has(funder)||at<firstExit.get(funder)!) firstExit.set(funder,at);
  }
  let remaining=split.gapCents;
  const gaps:[string,number][]=[];
  const order=split.shares.filter(row=>firstExit.has(row.funder))
    .map(row=>({funder:row.funder,uncovered:sum(entries.filter(entry=>entry.withdrawn&&entry.commitment.funder===row.funder)
      .map(entry=>entry.commitment.maxCents),'退出承诺合计')-row.retainedCents}))
    .filter(row=>row.uncovered>0)
    .sort((a,b)=>(firstExit.get(a.funder)!-firstExit.get(b.funder)!)||ordered(a.funder,b.funder));
  for (const row of order){
    const take=Math.min(row.uncovered,remaining);
    if (take>0) gaps.push([row.funder,take]);
    remaining-=take;
  }
  return {...split,gaps:gaps.map(([funder,cents])=>({funder,cents}))};
}

export function fundingGate(state:State,claim:Claim){
  const entries=commitmentsOf(state,claim.demand);
  if (!entries.length) return;
  requireValue(![...state.claims.values()].some(row=>row.demand===claim.demand),
    'funding-claims','该出资预算的需求已发放过凭证',409);
  const activeTotal=sum(entries.filter(entry=>!entry.withdrawn).map(entry=>entry.commitment.maxCents),'有效承诺合计');
  const remainder=claim.dueCents-activeTotal;
  const topUpPermitted=topUpAllowed(entries);
  if (remainder>0&&!topUpPermitted){
    const exited=entries.filter(entry=>entry.withdrawn)
      .map(entry=>entry.commitment.funder+' '+entry.commitment.maxCents+' 分').join('，');
    throw new Fault('funding-gap','出资份额缺口 '+remainder+' 分'+(exited?'（退出机构：'+exited+'）':'')+'，等待机构确认接手',409);
  }
  requireValue(remainder>=0,'funding-excess','承诺合计超过本次应付',409);
}

export function commitFunding(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','demand','maxCents','beneficiaryTopUp']);
  permissions(actor,['client'],undefined,actor.customer??'');
  const id=ref(v.id,'出资承诺编号');
  absent(state.funding,id);
  const {demand}=present(state.demands,ref(v.demand,'需求号'));
  requireValue(typeof v.beneficiaryTopUp==='boolean','choice','是否允许受益人补齐需为布尔值');
  const value:FundingCommitment={
    id,
    demand:demand.id,
    funder:actor.customer!,
    maxCents:integer(v.maxCents,1,100_000_000_000_000,'本次最高承担分值'),
    beneficiaryTopUp:v.beneficiaryTopUp as boolean,
    confirmedBy:actor.id,
    confirmedAt:at
  };
  const claims=[...state.claims.values()].filter(claim=>claim.demand===demand.id);
  requireValue(claims.length<=1,'funding-claims','该需求已有多份凭证，不能登记出资预算',409);
  if (claims.length===1){
    const entries=[...commitmentsOf(state,demand.id),{commitment:value,sequence:Number.MAX_SAFE_INTEGER,withdrawn:null}];
    const split=splitFor(claims[0],entries,paidByClaim(state,claims[0].id));
    requireValue(split.gapCents>=0&&split.shares.every(row=>row.openCents>=0),
      'funding-excess','承诺合计超过本次应付',409);
  }
  return [{type:'funding-committed',value}];
}

export function withdrawFunding(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['commitment','note']);
  permissions(actor,['client'],undefined,actor.customer??'');
  const entry=present(state.funding,ref(v.commitment,'出资承诺编号'));
  requireValue(entry.commitment.funder===actor.customer,'funding-scope','只能退出本机构的出资承诺',403);
  requireValue(entry.withdrawn===null,'funding-withdrawn','该承诺已经退出',409);
  return [{
    type:'funding-withdrawn',
    commitment:entry.commitment.id,
    demand:entry.commitment.demand,
    note:label(v.note,'退出原因',400),
    by:actor.id,
    at
  }];
}

function commitmentRows(entries:FundingEntry[]){
  return entries.map(entry=>({
    id:entry.commitment.id,
    funder:entry.commitment.funder,
    maxCents:entry.commitment.maxCents,
    beneficiaryTopUp:entry.commitment.beneficiaryTopUp,
    status:entry.withdrawn?'withdrawn':'active',
    confirmedBy:entry.commitment.confirmedBy,
    confirmedAt:entry.commitment.confirmedAt,
    withdrawnBy:entry.withdrawn?.by??null,
    withdrawnAt:entry.withdrawn?.at??null,
    withdrawnNote:entry.withdrawn?.note??null
  }));
}

function pendingGaps(entries:FundingEntry[]){
  interface Step {sequence:number;kind:'commit'|'exit';cents:number;funder:string}
  const steps:Step[]=entries.flatMap(entry=>{
    const rows:Step[]=[{sequence:entry.sequence,kind:'commit',cents:entry.commitment.maxCents,
      funder:entry.commitment.funder}];
    if (entry.withdrawn) rows.push({sequence:entry.withdrawn.sequence,kind:'exit',cents:entry.commitment.maxCents,
      funder:entry.commitment.funder});
    return rows;
  }).sort((a,b)=>a.sequence-b.sequence);
  let pool=0;
  const exits:Array<{funder:string;cents:number}>=[];
  for (const step of steps){
    if (step.kind==='exit'){
      pool=sum([pool,step.cents],'退出待接手份额');
      exits.push({funder:step.funder,cents:step.cents});
    } else {
      pool=Math.max(0,pool-step.cents);
    }
  }
  const gaps:Array<{funder:string;cents:number}>=[];
  for (const exit of exits){
    const take=Math.min(exit.cents,pool);
    pool-=take;
    if (take>0){
      const found=gaps.find(row=>row.funder===exit.funder);
      if (found) found.cents=sum([found.cents,take],'机构份额缺口');
      else gaps.push({funder:exit.funder,cents:take});
    }
  }
  return gaps;
}

export function fundingView(state:State,user:Actor,demandId:string){
  const {demand}=present(state.demands,demandId);
  const agreement=present(state.agreements,demand.agreement);
  const entries=commitmentsOf(state,demandId);
  if (user.role==='client'){
    requireValue(user.customer===agreement.customer||entries.some(entry=>entry.commitment.funder===user.customer),
      'customer-scope','该客户记录不可见',403);
  } else {
    permissions(user,['administrator','planner','reviewer','finance'],demand.station);
  }
  const commitments=commitmentRows(entries);
  const estimatedCents=product(demand.kg,agreement.centsPerKilogram,'预计费用');
  const activeTotal=sum(entries.filter(entry=>!entry.withdrawn).map(entry=>entry.commitment.maxCents),'有效承诺合计');
  const withdrawnTotal=sum(entries.filter(entry=>entry.withdrawn).map(entry=>entry.commitment.maxCents),'退出份额合计');
  const topUpPermitted=entries.length>0&&topUpAllowed(entries);
  const claim=[...state.claims.values()].find(row=>row.demand===demandId)??null;
  if (!claim){
    const shares=[...new Set(entries.filter(entry=>!entry.withdrawn).map(entry=>entry.commitment.funder))]
      .sort(ordered).map(funder=>{
        const committedCents=sum(entries.filter(entry=>!entry.withdrawn&&entry.commitment.funder===funder)
          .map(entry=>entry.commitment.maxCents),'机构承诺合计');
        return {funder,committedCents,retainedCents:0,topUpCents:0,paidCents:0,openCents:committedCents};
      });
    return {
      demand:demand.id,
      customer:agreement.customer,
      claim:null,
      dueCents:null,
      estimatedCents,
      topUpPermitted,
      commitments,
      shares,
      gaps:pendingGaps(entries),
      totals:{committedCents:activeTotal,withdrawnCents:withdrawnTotal,estimatedCents,gapCents:null}
    };
  }
  const funding=claimFunding(state,claim.id);
  return {
    demand:demand.id,
    customer:agreement.customer,
    claim:claim.id,
    dueCents:claim.dueCents,
    estimatedCents,
    topUpPermitted,
    commitments,
    shares:funding.shares,
    gaps:funding.gaps,
    totals:{
      committedCents:sum(funding.shares.map(row=>row.committedCents),'承担合计'),
      paidCents:sum(funding.shares.map(row=>row.paidCents),'已付合计'),
      openCents:sum(funding.shares.map(row=>row.openCents),'未付合计'),
      withdrawnCents:withdrawnTotal,
      gapCents:funding.gapCents
    }
  };
}

export function funderReport(state:State,user:Actor,funder:string,month:string){
  if (user.role==='client'){
    requireValue(user.customer===funder,'customer-scope','该客户记录不可见',403);
  } else {
    permissions(user,['finance','administrator']);
  }
  const lines=[];
  for (const claim of state.claims.values()){
    if (claim.month!==month) continue;
    if (user.role==='finance'&&claim.station!==user.station) continue;
    const share=claimFunding(state,claim.id).shares.find(row=>row.funder===funder);
    if (!share||(share.committedCents===0&&share.paidCents===0)) continue;
    const statement=[...state.statements.values()].find(entry=>entry.statement.lines.some(line=>line.claim===claim.id));
    lines.push({
      claim:claim.id,
      statement:statement?.statement.id??null,
      station:claim.station,
      beneficiary:claim.customer,
      claimDueCents:claim.dueCents,
      committedCents:share.committedCents,
      retainedCents:share.retainedCents,
      topUpCents:share.topUpCents,
      paidCents:share.paidCents,
      openCents:share.openCents
    });
  }
  lines.sort((a,b)=>ordered(a.claim,b.claim));
  return {
    funder,
    month,
    lines,
    totals:{
      committedCents:sum(lines.map(line=>line.committedCents),'承担合计'),
      paidCents:sum(lines.map(line=>line.paidCents),'已付合计'),
      openCents:sum(lines.map(line=>line.openCents),'未付合计')
    }
  };
}
