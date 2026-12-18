import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import type { HeadlessPidRegistry } from '../spawn-process/headless-pid-registry.js';


const ref = (row:any) => row?.researchSession ?? row?.pluginRefs?.['res-workflow']?.researchSession;
function running(pid:number, start:string, parent:number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ')+2).split(' ');
    return !['Z','X'].includes(fields[0]!) && Number(fields[1])===parent && fields[19]===start;
  } catch { return false; }
}
type Exit = {launchId:string;pid:number;startTime:string;endedAt:string;exitCode:number|null;signal:string|null};
type Entry = {id:string;cwd:string;sid?:string;file?:string;pid?:number;start?:string;keeper?:number;
  exit?:Exit;registered?:boolean;lost?:boolean;proofs:Map<string,number>};
// Process-local by design. No PID file, dashboard event or HTTP header can
// mint an observation after this server loses its original keeper pipe.
export function createResearchNative(registry:(id:string)=>{pid:number;keeperPid:number}|undefined, gone:(id:string)=>boolean, gateway?:HeadlessPidRegistry, registered?:(token:string)=>void) {
  const entries=new Map<string,Entry>();
  function launch(token:string,cwd:string,id:string=randomUUID(),prior?:any) {
    if (!token || !/^[a-f0-9-]{36}$/.test(id)) throw Error('invalid research launch');
    const previous=entries.get(token);
    if (prior ? !previous?.exit || previous.id!==prior.launchId || previous.id===id || previous.sid!==prior.id
      || previous.file!==prior.sessionFile || previous.cwd!==cwd || !gone(prior.id) : previous!==undefined) throw Error('research predecessor unconfirmed');
    const row:Entry={id,cwd,sid:prior?.id,file:prior?.sessionFile,proofs:new Map()};
    let announced:{sid:string;pid:number}|undefined;
    function bind() {
      if (!announced || !row.pid || row.lost || entries.get(token)!==row) return;
      if (announced.pid!==row.pid || (row.sid && row.sid!==announced.sid)) { row.lost=true;cancel?.();return; }
      row.sid=announced.sid;
      row.registered=true;
      cancel?.();
      if (!row.exit) gateway?.linkByToken(token,row.sid,row.pid);
      // The bridge may have cleared the watchdog before the server armed it.
      // A delayed keeper start frame completing this exact join clears it too.
      registered?.(token);
    }
    // The gateway can register before spawnKeeperFor returns its handle.
    const cancel=gateway?.reserveResearchLink?.(token,(sid,pid)=>{
      if (announced && (sid!==announced.sid || pid!==announced.pid)) {row.lost=true;cancel?.();return;}
      announced={sid,pid};bind();
    });
    entries.set(token,row);
    function attach(transportId:string,keeper:ChildProcess,sockPath?:string) {
      const pipe=keeper.stdio[3];
      if (!pipe || !('readable' in pipe) || !keeper.pid || row.keeper || entries.get(token)!==row) throw Error('keeper event channel unavailable');
      row.keeper=keeper.pid;
      if (gateway && sockPath) gateway.register(keeper.pid,cwd,keeper,token,{keeperPid:keeper.pid,keeperSockPath:sockPath});
      let buf='';
      const lost=()=>{cancel?.();if (!row.exit) row.lost=true;row.proofs.clear();};
      pipe.on('error',lost).on('close',lost).on('end',lost);
      pipe.on('data',(chunk:Buffer)=>{
        if (row.lost || entries.get(token)!==row) return;
        buf+=chunk.toString('utf8');
        try {
          let end;
          while ((end=buf.indexOf('\n'))>=0) {
            if (end>1024) throw Error();
            const e=JSON.parse(buf.slice(0,end));buf=buf.slice(end+1);
            if (row.exit || e.transportId!==transportId || e.launchId!==id || e.keeperPid!==keeper.pid || !Number.isSafeInteger(e.pid)
                || e.pid<=1 || e.pid===keeper.pid || typeof e.startTime!=='string' || !/^\d+$/.test(e.startTime)) throw Error();
            if (e.type==='start' && !row.pid) {row.pid=e.pid;row.start=e.startTime;bind();continue;}
            if (!row.pid || row.pid!==e.pid || row.start!==e.startTime) throw Error();
            if (e.type==='request' && /^[a-f0-9]{32}:[a-f0-9]{64}$/.test(e.proof)) {
              const now=Date.now();for (const [key,t] of row.proofs) if (t<now) row.proofs.delete(key);
              if (row.proofs.size<128) row.proofs.set(e.proof,now+10000);
            } else if (e.type==='exit' && Number.isFinite(Date.parse(e.endedAt)) &&
              ((Number.isInteger(e.exitCode)&&e.signal===null)||(e.exitCode===null&&/^SIG[A-Z0-9]+$/.test(e.signal)))) {
              row.exit={launchId:id,pid:e.pid,startTime:e.startTime,endedAt:e.endedAt,exitCode:e.exitCode,signal:e.signal};
              row.proofs.clear();
            } else throw Error();
          }
          if (buf.length>1024) throw Error();
        } catch {lost();}
      });
    }
    function refused(){
      if (entries.get(token)!==row || row.keeper) return false;
      cancel?.();
      if (previous) entries.set(token,previous);else entries.delete(token);
      return true;
    }
    return {id,attach,refused};
  }
  function project(session:any) {
    const p=ref(session); if (!p?.parentSessionId) return session;
    const row=entries.get(p.spawnToken);
    const unknown={...session,launchId:undefined,workerExit:null,live:undefined,nativeLivenessUnknown:true,nativeRegistrationConfirmed:false,dataUnavailable:true};
    if (!row || row.lost || row.cwd!==session.cwd || row.cwd!==p.workflowCwd || !session.id || !session.sessionFile ||
        (row.sid && row.sid!==session.id) || (row.file && row.file!==session.sessionFile) || !row.pid || !row.start || !row.keeper) return unknown;
    if (row.sid && row.registered) row.file ??= session.sessionFile;
    if (row.exit) {
      if (!row.sid || session.resuming || !gone(session.id)) return unknown;
      return {...session,launchId:row.id,workerExit:{...row.exit},pid:undefined,status:'ended',live:false,nativeRegistrationConfirmed:!!row.registered};
    }
    const link=registry(session.id);
    if (link?.pid!==row.pid || link.keeperPid!==row.keeper || session.resuming || session.dataUnavailable ||
        !['active','idle','streaming'].includes(session.status) || !running(row.pid,row.start,row.keeper)) return unknown;
    row.sid=session.id;row.file=session.sessionFile;row.registered=true;
    return {...session,launchId:row.id,pid:row.pid,workerExit:null,live:true,nativeRegistrationConfirmed:true};
  }
  async function source(session:any,route:string,body:any,nonce:unknown) {
    if (!ref(session)?.parentSessionId) return undefined;
    const reject=()=>{throw Error('native request source unconfirmed');};
    if (session.id!==body.sessionId || typeof nonce!=='string'|| !/^[a-f0-9]{32}$/.test(nonce)) return reject();
    const row=entries.get(ref(session).spawnToken);
    if (!row || !project(session).live) return reject();
    const digest=createHash('sha256').update(route+'\n'+JSON.stringify(body)).digest('hex');
    const key=nonce+':'+digest;
    // The HTTP and keeper sockets are independent; either can arrive first.
    for (let i=0; i<20 && !row.proofs.has(key) && !row.lost && !row.exit; i++) await new Promise(r=>setTimeout(r,5));
    const validUntil=row.proofs.get(key);row.proofs.delete(key);
    if (!validUntil || validUntil<Date.now() || entries.get(ref(session).spawnToken)!==row || !project(session).live) return reject();
    return {launchId:row.id,sessionId:row.sid,pid:row.pid,startTime:row.start,digest,route};
  }
  function needsTracking(token?:string,keeperPid?:number) {
    const row=token && entries.get(token);
    if (!row) return true;
    return row.keeper===keeperPid && !row.registered && !row.exit;
  }
  return {launch,project,source,needsTracking};
}
