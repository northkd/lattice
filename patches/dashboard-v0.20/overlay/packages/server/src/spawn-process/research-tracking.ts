import { loadConfig, type SpawnStrategy } from '@blackbelt-technology/pi-dashboard-shared/config.js';
import type { SpawnResult } from './process-manager.js';
import { keeperOptsFromSpawnResult, type HeadlessPidRegistry } from './headless-pid-registry.js';
import { armSpawnWatchdog } from './spawn-register-watchdog.js';

export function researchTracker(registry:HeadlessPidRegistry, pending:Map<string,number>,
    needsTracking:(token?:string,keeper?:number)=>boolean) {
  return (cwd:string, result:SpawnResult, strategy:SpawnStrategy=loadConfig().spawnStrategy, timeout?:number)=>{
    // The gateway may already have cleared this token inside the crash window.
    if (!result.success || !needsTracking(result.spawnToken,result.pid)) return;
    armSpawnWatchdog(cwd,strategy,result,undefined,timeout);
    if(result.process && result.pid) registry.register(result.pid,cwd,result.process,result.spawnToken,keeperOptsFromSpawnResult(result));
    if(result.dashboardSpawned) pending.set(cwd,(pending.get(cwd) ?? 0)+1);
  };
}
