import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT, walkFiles } from '../../tools/lib/project.mjs';

test('compact and detailed import panels share readiness, progress, busy and live guards', async () => {
  let payload={source:{counts:{freeAgentStatus:'blocked',freeAgentCount:null}}};
  const connection={state:{endpoint:{exportUrl:'https://example.test/export'},latestExport:{status:'ready'}}};
  const panels={compact:{outerHTML:''},full:{outerHTML:''}};
  let service;
  const listeners={};
  const window={FranchiseHQ:{leagueTenant:{getCurrentLeague:()=>({slug:'league-two'})},leagueExportUrl:{diagnostics:()=>connection},defineModuleService:(_scope,_id,value)=>{service=value;}},addEventListener:(name,callback)=>{listeners[name]=callback;}};
  const context=vm.createContext({window,document:{addEventListener:()=>{},querySelectorAll:selector=>selector==='[data-compact-import-panel]'?[panels.compact]:[panels.full]},setTimeout:()=>0,fetch:async()=>({ok:true,json:async()=>payload}),console});
  vm.runInContext(await readFile(new URL('../../league-engine/one-click-import.js',import.meta.url),'utf8'),context);
  await service.refresh();
  const button=(html,attribute)=>html.match(new RegExp(`<button[^>]*${attribute}[^>]*>`))?.[0];
  assert.doesNotMatch(button(service.renderCompactPanel(),'data-import-latest-export'),/disabled/);
  assert.match(service.renderCompactPanel(),/data-import-in-place/);
  assert.match(service.renderCompactPanel(), /class="hq-facts hq-import-summary"[\s\S]*Latest snapshot[\s\S]*Latest export[\s\S]*data-import-in-place/);
  assert.ok(button(service.renderCompactPanel(),'data-refresh-companion-import'));
  assert.doesNotMatch(service.renderCompactPanel(),/role="progressbar"/,'idle imports do not show a misleading 0% progress bar');
  assert.match(service.renderCompactPanel(),/Free Agents/);
  assert.match(service.renderCompactPanel(),/Unavailable/);
  assert.doesNotMatch(service.renderCompactPanel(),/Click-to-live|Source check|Atomic Activation|Browser Refresh|phase-list/);
  assert.match(service.renderPanel(),/>unknown</);
  for(const status of ['loading','receiving','review-required','revoked']){
    connection.state.latestExport.status=status;
    assert.match(button(service.renderCompactPanel(),'data-import-latest-export'),/disabled/);
    assert.match(button(service.renderPanel(),'data-import-latest-export'),/disabled/);
  }
  connection.state.latestExport.status='ready';connection.busy=true;
  for(const attr of ['data-refresh-companion-import','data-import-latest-export'])assert.match(button(service.renderCompactPanel(),attr),/disabled/);
  connection.busy=false;
  payload.run={status:'running',currentPhase:'map-statistics',progress:100*5.5/9};
  await service.refresh();
  assert.match(service.renderCompactPanel(),/Map Statistics/);
  assert.match(service.renderCompactPanel(),/aria-valuenow="50"/);
  assert.match(service.renderPanel(),/>50%</);
  listeners['franchisehq:permanent-export-updated']();
  assert.match(panels.compact.outerHTML,/aria-valuenow="50"/);
  payload.run={activationPerformed:true,status:'preview-ready'};
  await service.refresh();
  assert.match(button(service.renderCompactPanel(),'data-import-latest-export'),/disabled/);
  assert.doesNotMatch(service.renderCompactPanel(),/role="progressbar"/);
  assert.match(service.renderCompactPanel(),/Latest Export Live/);
  for(const status of ['not-started','failed','partial','review-required']){
    payload.discordScheduleSync={status};await service.refresh();
    for(const html of [service.renderCompactPanel(),service.renderPanel()]){
      assert.doesNotMatch(button(html,'data-import-latest-export'),/disabled/);
      assert.match(html,/Re-run Import/);
    }
  }
  for(const status of ['completed','running','not-required']){
    payload.discordScheduleSync={status};await service.refresh();
    assert.match(button(service.renderCompactPanel(),'data-import-latest-export'),/disabled/);
  }
  payload={};await service.refresh();
  assert.match(button(service.renderCompactPanel(),'data-import-latest-export'),/disabled/);
});
import { hashToken } from '../../functions/_lib/auth.js';
import { onRequestGet as getCandidateImport, onRequestPost as candidateImport, retainedPeriodBundle, sourceFingerprint } from '../../functions/api/leagues/[leagueSlug]/companion/candidate-import.js';
import { onRequestPost as startImportJob } from '../../functions/api/leagues/[leagueSlug]/companion/import-job.js';
import { onRequestPost as mapSchedule, selectAuthoritativeScheduleGames, selectRetainedScheduleCaptures, isUnassignedSchedulePlaceholder } from '../../functions/api/leagues/[leagueSlug]/companion/map-schedule.js';
import { onRequestPost as mapPlayers, rebaseCarriedRoster } from '../../functions/api/leagues/[leagueSlug]/companion/map-players.js';
import { onRequestPost as mapStatistics, authoritativeStatisticsPeriod, selectAuthoritativeStatisticsCaptures, statisticsRouteOptionalEmpty, statisticsRouteOutsideCandidateScope } from '../../functions/api/leagues/[leagueSlug]/companion/map-statistics.js';
import { onRequestPost as buildSnapshot } from '../../functions/api/leagues/[leagueSlug]/companion/build-snapshot.js';
import { competitionState, executeCompetitionAction } from '../../functions/api/leagues/[leagueSlug]/competition.js';
import { onRequestPost as validateSnapshot } from '../../functions/api/leagues/[leagueSlug]/companion/snapshot-lifecycle.js';
import { resolveMaddenPeriod, resolveMaddenSchedulePeriods } from '../../functions/_lib/madden-period.js';
import { canonicalSchedulePeriod, currentStatePeriodEvidence, proveCurrentSchedulePeriod, scheduleAdvanceDecision } from '../../functions/_lib/schedule-integrity.js';
import { rosterCarryForwardEligibility } from '../../functions/_lib/permanent-league-export.js';
import {
  CANDIDATE_IMPORT_PHASES,
  CANDIDATE_MAPPING_REVISION,
  candidateCoverageWarnings,
  candidateCompleteness,
  candidateHistoricalBackfill,
  candidateHistoryCarryForward,
  candidateScheduleCarryForward,
  candidateMergedPeriodCoverage,
  candidateMergedWeekCoverage,
  candidateNormalizePeriod,
  candidateProgress,
  candidateRetryGuidance,
  candidateSourceFingerprintMaterial,
  candidateSourceCoverage,
  nextCandidatePhase
} from '../../functions/_lib/candidate-import.js';

function d1(database) {
  const statement = (sql, values = []) => ({
    sql,
    values,
    bind(...next) { return statement(sql,next); },
    async first() { return database.prepare(sql).get(...values) || null; },
    async all() { return { results:database.prepare(sql).all(...values) }; },
    async run() {
      const result=database.prepare(sql).run(...values);
      return { meta:{ changes:Number(result.changes||0) } };
    }
  });
  return {
    prepare:sql=>statement(sql),
    async batch(statements) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results=[];
        for(const item of statements)results.push(await item.run());
        database.exec('COMMIT');
        return results;
      } catch(error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

async function database() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const files=(await walkFiles()).filter(file=>/^migrations\/\d+_.+\.sql$/.test(file)).sort();
  for(const file of files)db.exec(await readFile(path.join(ROOT,file),'utf8'));
  db.prepare(`INSERT INTO leagues (id,name,product_name,slug,public_status,tenant_status,timezone)
    VALUES (?,?,?,?,?,?,?)`).run('league-1','FGC','FranchiseHQ','fgc','active','enabled','America/Chicago');
  db.prepare(`INSERT INTO users (id,discord_user_id,discord_username,display_name)
    VALUES (?,?,?,?)`).run('commissioner-1','discord-1','commissioner','Commissioner');
  db.prepare(`INSERT INTO franchise_seasons
    (id,league_id,source_system,source_franchise_id,source_season_id,game_release,display_name,season_year)
    VALUES (?,?,?,?,?,?,?,?)`).run(
      'season-2026','league-1','ea-madden-companion','742482','1','Madden NFL 27','FGC Madden 27 · Season 1',2026
    );
  db.prepare(`INSERT INTO madden_discovery_sessions
    (id,league_id,token_hash,status,expires_at,opened_by_user_id)
    VALUES (?,?,?,?,?,?)`).run(
      'capture-1','league-1','capture-token-hash','review_required','2099-01-01T00:00:00.000Z','commissioner-1'
    );
  return db;
}

test('retained export maps all 722 selected Week 7 statistics through the real start/next endpoints',async()=>{
  const sqlite=await database();
  try{
    sqlite.exec(`INSERT INTO league_memberships (id,league_id,user_id,role,active) VALUES ('stats-member','league-1','commissioner-1','commissioner',1);
      INSERT INTO companion_import_destinations (id,league_id,franchise_season_id,label,status,created_by_user_id) VALUES ('stats-destination','league-1','season-2026','Statistics fixture','active','commissioner-1');`);
    const token='statistics-fixture-session';
    sqlite.prepare(`INSERT INTO sessions (id,user_id,session_token_hash,expires_at) VALUES ('stats-session','commissioner-1',?,'2099-01-01T00:00:00.000Z')`).run(await hashToken(token));
    const objects=new Map(),ids=[],reads=[];
    const categories={defense:335,kicking:31,punting:24,passing:27,receiving:150,rushing:129,team:26};
    for(const [category,count] of Object.entries(categories)){
      const id=`selected-${category}`,route=`xbsx/742482/week/reg/7/${category}`;
      ids.push(id);
      const payload=JSON.stringify({records:Array.from({length:count},(_,i)=>({playerId:i+1,teamId:1,playerName:`Player ${i+1}`,calendarYear:2027,weekIndex:6,stageIndex:1,yards:10,gameId:i+1}))});
      objects.set(id,payload);
      sqlite.prepare(`INSERT INTO companion_route_captures (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key) VALUES (?,'league-1','capture-1',?,'POST',?,?,?)`).run(id,route,payload.length,id,id);
      // A newer empty capture of the same route must not replace the exact selected source.
      sqlite.prepare(`INSERT INTO companion_route_captures (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key,received_at) VALUES (?,'league-1','capture-1',?,'POST',20,?,?,'2099-01-01')`).run(`empty-${category}`,route,`empty-${category}`,`empty-${category}`);
    }
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,created_by_user_id,source_counts_json) VALUES ('stats-candidate','league-1','stats-destination','capture-1','stats-fingerprint','running','map-statistics','commissioner-1',?)`).run(JSON.stringify({sourceCaptureIds:ids}));
    const db=d1(sqlite),env={DB:db,FRANCHISE_HQ_DB:db,COMPANION_EXPORTS:{get:async key=>{
      reads.push(key);assert.ok(objects.has(key),`Unexpected source ${key}`);
      return{arrayBuffer:async()=>new TextEncoder().encode(objects.get(key)).buffer};
    }}};
    const context=body=>({request:new Request('https://franchisehq.app/api/leagues/fgc/companion/map-statistics',{method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},body:JSON.stringify(body)}),params:{leagueSlug:'fgc'},env});
    const started=await mapStatistics(context({action:'start',candidateImportRunId:'stats-candidate'}));
    let result=await started.json();assert.equal(started.status,200,JSON.stringify(result));
    assert.equal(result.deltaPlan.totalRoutes,7);assert.equal(result.deltaPlan.changedOrNewRoutes,7);
    const runId=result.mappingRun.id;
    for(let attempt=0;!result.complete&&attempt<10;attempt++){
      const response=await mapStatistics(context({action:'next',runId,batches:4}));
      result=await response.json();assert.equal(response.status,200,JSON.stringify(result));
    }
    assert.equal(result.complete,true);assert.equal(result.mappingRun.recordCount,722);
    assert.equal(result.progress.failed,0);assert.equal(result.activationPerformed,false);
    assert.deepEqual(new Set(reads),new Set(ids));
    assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM league_active_snapshots').get().c,0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM companion_canonical_statistics_preview WHERE week_index=7').get().c,722);
  }finally{sqlite.close()}
});

test('current-period proof ignores schedule rows and requires exact forward transitions',()=>{
  const period=(stage,week)=>canonicalSchedulePeriod({stage,week});
  const root=currentStatePeriodEvidence({weekIndex:0,stageIndex:1,standings:[{weekIndex:17,stageIndex:1}]},'xbsx/742482/league');
  const proof=proveCurrentSchedulePeriod([{currentPeriodEvidence:root},{datasetType:'schedule',period:{...period('reg',18),playable:true}}]);
  assert.equal(proof.period.key,'regular-season:1');
  assert.equal(currentStatePeriodEvidence({weekIndex:17,stageIndex:1},'xbsx/742482/week/reg/18/schedules').length,0);
  assert.equal(proveCurrentSchedulePeriod([{datasetType:'schedule',period:{...period('reg',18),playable:true}}]).status,'unknown');
  assert.equal(proveCurrentSchedulePeriod([{currentPeriodEvidence:[...root,...currentStatePeriodEvidence({weekIndex:1,stageIndex:1},'xbsx/742482/standings')]}]).status,'ambiguous');
  const previous={id:'previous',season_year:2026,week_index:1,manifest_json:JSON.stringify({currentPeriod:period('reg',1)})};
  const decision=(to,prior=previous,p=proof)=>scheduleAdvanceDecision(prior,{period:to,proof:p,seasonYear:2026});
  assert.equal(decision(period('reg',2)).allowed,true);
  for(const [to,reason] of [[period('reg',1),'same-week'],[period('reg',0),'backward-period'],[period('reg',3),'skipped-period']])assert.equal(decision(to).reason,reason);
  assert.equal(decision(period('reg',1),null).reason,'initial-import');
  assert.equal(decision(period('reg',2),previous,{status:'ambiguous'}).allowed,false);
  assert.equal(decision(period('reg',2),{...previous,season_year:2025}).reason,'season-change');
  const nextSeason=candidateSourceCoverage({sourceMarkers:{currentPeriod:proof},datasetInventory:[
    {datasetType:'schedule',routePath:'xbsx/742482/week/reg/1/schedules'},
    {datasetType:'statistics',routePath:'xbsx/742482/week/reg/1/passing'}
  ]},{...previous,week_index:18,manifest_json:'{}'},{seasonYear:2027});
  assert.notEqual(nextSeason.importMode,'historical-backfill');assert.equal(nextSeason.activePeriod,null);
  for(const week of [1,2,3,4]){
    const preseason={...previous,week_index:week,manifest_json:JSON.stringify({currentPeriod:period('pre',week)})};
    assert.equal(decision(period('reg',1),preseason).allowed,true);
    assert.equal(decision(period('reg',1),preseason).reason,'preseason-to-regular-opening');
    assert.equal(decision(period('reg',2),preseason).allowed,false);
    assert.equal(decision(period('reg',1),preseason,{status:'ambiguous'}).allowed,false);
    assert.equal(decision(period('reg',1),{...preseason,season_year:2025}).reason,'season-change');
  }
  assert.equal(currentStatePeriodEvidence({weekIndex:' ',stageIndex:1},'xbsx/742482/league')[0].invalid,true);
  const ui=vm.createContext({window:{FranchiseHQ:{}}});
  return readFile(new URL('../../league-engine/week-context.js',import.meta.url),'utf8').then(code=>{
    vm.runInContext(code,ui);
    const selected=ui.window.FranchiseHQ.canonicalWeekContext.resolveSeason({weekIndex:1,seasonYear:2026,currentPeriod:proof.period},[{stageIndex:1,weekIndex:17}]);
    assert.equal(selected.week,1);assert.equal(selected.authority,'active-snapshot');
  });
});

for(const optimized of [false,true])test(`272-game full-season build and retained identity (${optimized?'server batches':'small checkpoints'})`,async(t)=>{
  const sqlite=await database();
  try{
    sqlite.prepare(`INSERT INTO league_memberships (id,league_id,user_id,role,active) VALUES ('membership-full','league-1','commissioner-1','commissioner',1)`).run();
    const token='full-season-fixture';
    sqlite.prepare(`INSERT INTO sessions (id,user_id,session_token_hash,expires_at) VALUES ('session-full','commissioner-1',?,'2099-01-01T00:00:00.000Z')`).run(await hashToken(token));
    sqlite.exec(`INSERT INTO league_game_years (id,league_id,game_release,edition_year,display_name,status) VALUES ('year-full','league-1','Madden NFL 27',27,'Madden NFL 27','active');
      INSERT INTO game_year_franchise_seasons (game_year_id,league_id,franchise_season_id) VALUES ('year-full','league-1','season-2026');
      INSERT INTO companion_import_destinations (id,league_id,franchise_season_id,label,status,created_by_user_id,game_year_id) VALUES ('destination-full','league-1','season-2026','Full season','active','commissioner-1','year-full');`);
    const objects=new Map(),addCapture=(id,route,payload)=>{
      const key=`fixture/${id}`;objects.set(key,JSON.stringify(payload));
      sqlite.prepare(`INSERT INTO companion_route_captures (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key) VALUES (?,'league-1','capture-1',?,'POST',100,?,?)`).run(id,route,id,key);
      sqlite.prepare(`INSERT INTO madden_discovery_session_captures (session_id,league_id,capture_id,route_path) VALUES ('capture-1','league-1',?,?)`).run(id,route);
    };
    addCapture('teams-full','xbsx/742482/leagueteams',{});
    addCapture('standings-full','xbsx/742482/standings',{teamStandingInfoList:Array.from({length:32},(_,i)=>({teamId:`team-${i}`,wins:0,losses:0,calendarYear:2026,weekIndex:17,stageIndex:1}))});
    const payload=[];
    for(let week=1;week<=18;week++){
      const teams=Array.from({length:32},(_,i)=>i).filter(i=>!(week>=5&&week<=12&&Math.floor(i/4)===week-5));
      for(let i=0;i<teams.length;i+=2)payload.push({gameId:`game-${week}-${i}`,weekIndex:week-1,stageIndex:1,calendarYear:2026,homeTeamId:`team-${teams[i]}`,awayTeamId:`team-${teams[i+1]}`});
    }
    assert.equal(payload.length,272);
    const route='xbsx/742482/week/reg/0/schedules';
    addCapture('schedule-full',route,{gameScheduleInfoList:payload});
    sqlite.exec(`INSERT INTO companion_team_mapping_runs (id,league_id,discovery_session_id,source_capture_id,source_route_path) VALUES ('teams-run','league-1','capture-1','teams-full','xbsx/742482/leagueteams');
      INSERT INTO companion_player_mapping_runs (id,league_id,discovery_session_id,source_capture_id,source_route_path) VALUES ('players-run','league-1','capture-1','teams-full','xbsx/742482/leagueteams');
      INSERT INTO companion_statistics_mapping_runs (id,league_id,discovery_session_id) VALUES ('stats-run','league-1','capture-1');`);
    for(let i=0;i<32;i++){
      sqlite.prepare(`INSERT INTO companion_canonical_teams_preview (mapping_run_id,league_id,external_id,display_name,source_record_json) VALUES ('teams-run','league-1',?,?,'{}')`).run(`team-${i}`,`Team ${i}`);
    }
    const playerInsert=sqlite.prepare(`INSERT INTO companion_canonical_players_preview
      (mapping_run_id,league_id,external_id,team_external_id,display_name,source_record_json)
      VALUES ('players-run','league-1',?,?,?,'{}')`);
    for(let i=0;i<2046;i++)playerInsert.run(`player-${i}`,`team-${i%32}`,`Player ${i}`);
    const statisticInsert=sqlite.prepare(`INSERT INTO companion_canonical_statistics_preview
      (mapping_run_id,league_id,external_key,category,season_year,stage,week_index,player_external_id,
       team_external_id,player_name,metrics_json,source_route_path,source_record_json)
      VALUES ('stats-run','league-1',?,'passing',2026,'regular-season',1,?,?,?,'{}','xbsx/742482/week/reg/1/passing','{}')`);
    const statisticCount=8271;
    for(let i=0;i<statisticCount;i++)statisticInsert.run(`stat-${i}`,`player-${i%2046}`,`team-${i%32}`,`Player ${i%2046}`);
    const proof={status:'proven',source:'current-state-metadata',period:canonicalSchedulePeriod({stage:'reg',week:1})};
    const coverage=candidateSourceCoverage({sourceMarkers:{currentPeriod:proof},datasetInventory:[
      {datasetType:'schedule',routePath:route,recordCount:272,periodSource:'payload-schedule-aggregate',canonicalPeriods:resolveMaddenSchedulePeriods(route,payload)},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/1/passing',recordCount:statisticCount}
    ]});
    assert.equal(coverage.currentWeek,1);assert.equal(coverage.scheduleHorizon.week,18);
    assert.equal(coverage.futureSchedulePeriods.length,17);assert.deepEqual(candidateCoverageWarnings(coverage),[]);
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,created_by_user_id,source_counts_json) VALUES ('candidate-full','league-1','destination-full','capture-1','fingerprint-full','running','build-candidate','commissioner-1',?)`).run(JSON.stringify({sourceCoverage:coverage}));
    let planWrites=0,planReads=0;
    const db=d1(sqlite),env={DB:db,FRANCHISE_HQ_DB:db,COMPANION_EXPORTS:{
      get:async key=>{if(key.startsWith('snapshot-build-plans/'))planReads++;return objects.has(key)?{text:async()=>objects.get(key),arrayBuffer:async()=>new TextEncoder().encode(objects.get(key)).buffer}:null;},
      put:async(key,value)=>{if(key.startsWith('snapshot-build-plans/'))planWrites++;objects.set(key,value);}
    }};
    let writeStatements=0,batchedStatements=0,writeBatches=0;
    const prepare=db.prepare,batch=db.batch;
    const tracked=statement=>({...statement,bind(...values){return tracked(statement.bind(...values));},async run(){
      if(statement.sql.includes('INSERT INTO league_snapshot_records'))writeStatements++;
      return statement.run();
    }});
    db.prepare=sql=>tracked(prepare(sql));
    db.batch=async statements=>{
      const writes=statements.filter(item=>item.sql.includes('INSERT INTO league_snapshot_records'));
      if(writes.length){writeBatches++;batchedStatements+=writes.length;assert.ok(writes.length<=4);}
      return batch(statements);
    };
    const context=body=>({request:new Request('https://franchisehq.app/api/leagues/fgc/companion/test',{method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},body:JSON.stringify(body)}),params:{leagueSlug:'fgc'},env});
    const mapped=await mapSchedule(context({discoverySessionId:'capture-1'}));
    assert.equal(mapped.status,200);const mapping=await mapped.json();assert.equal(mapping.mappingRun.gameCount,272);
    sqlite.prepare(`UPDATE companion_candidate_import_runs SET team_mapping_run_id='teams-run',player_mapping_run_id='players-run',schedule_mapping_run_id=?,statistics_mapping_run_id='stats-run' WHERE id='candidate-full'`).run(mapping.mappingRun.id);
    let built=await buildSnapshot(context({action:'start',limit:50,candidateImportRunId:'candidate-full',teamMappingRunId:'teams-run',playerMappingRunId:'players-run',scheduleMappingRunId:mapping.mappingRun.id,statisticsMappingRunId:'stats-run'}));
    let result=await built.json();assert.equal(built.status,200,JSON.stringify(result));
    assert.equal(result.complete,false);assert.equal(result.buildJob.processedCount,0);assert.equal(result.buildJob.totalCount,null);
    const buildSnapshotId=result.snapshot.snapshotId;
    built=await buildSnapshot(context({action:'start',candidateImportRunId:'candidate-full'}));
    result=await built.json();assert.equal(built.status,200,JSON.stringify(result));
    assert.equal(result.snapshot.snapshotId,buildSnapshotId,'a repeated start must resume the durable checkpoint');
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM league_snapshots WHERE id=?`).get(buildSnapshotId).count,1);
    let buildCalls=0;
    for(let i=0;i<30&&result.buildJob.phase!=='games';i++){
      built=await buildSnapshot(context({action:'next',limit:optimized?4000:500,candidateImportRunId:'candidate-full',snapshotId:buildSnapshotId}));
      buildCalls++;
      result=await built.json();assert.equal(built.status,200,JSON.stringify(result));
    }
    assert.equal(result.buildJob.phase,'games');

    // Reproduce the Production v2 checkpoint: 304 games were planned because
    // 32 exact Madden IDs appeared twice, while D1 retained 272 unique rows.
    const insertLegacyGame=sqlite.prepare(`INSERT INTO league_snapshot_records
      (snapshot_id,league_id,domain,external_id,data_json) VALUES (?,'league-1','games',?,?)`);
    for(const game of payload)insertLegacyGame.run(buildSnapshotId,game.gameId,JSON.stringify({
      external_id:game.gameId,season_year:2026,stage:'regular-season',week_index:game.weekIndex+1,
      home_team_external_id:`old-${game.homeTeamId}`,away_team_external_id:`old-${game.awayTeamId}`
    }));
    const legacySnapshot=sqlite.prepare(`SELECT manifest_json FROM league_snapshots WHERE id=?`).get(buildSnapshotId);
    const legacyManifest=JSON.parse(legacySnapshot.manifest_json);
    legacyManifest.buildState.mode='checkpointed-domain-v2';
    legacyManifest.buildState.currentDomain='games';
    legacyManifest.buildState.domains.games={total:304,processed:272,complete:false,meta:{}};
    sqlite.prepare(`UPDATE league_snapshots SET game_count=304,manifest_json=? WHERE id=?`)
      .run(JSON.stringify(legacyManifest),buildSnapshotId);

    built=await buildSnapshot(context({action:'next',limit:125,candidateImportRunId:'candidate-full',snapshotId:buildSnapshotId}));
    result=await built.json();assert.equal(built.status,200,JSON.stringify(result));
    assert.equal(result.buildJob.phase,'games');
    assert.match(result.buildJob.checkpointToken,/checkpointed-domain-v3:regular-and-playoff-only-v3:games:125/);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM league_snapshot_records
      WHERE snapshot_id=? AND domain='games'`).get(buildSnapshotId).count,272);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM league_snapshot_records
      WHERE snapshot_id=? AND domain='games' AND json_extract(data_json,'$.home_team_external_id') LIKE 'old-%'`)
      .get(buildSnapshotId).count,147);
    for(let i=0;i<100&&!result.complete;i++){
      built=await buildSnapshot(context({action:'next',limit:optimized?4000:500,candidateImportRunId:'candidate-full',snapshotId:buildSnapshotId}));
      buildCalls++;
      result=await built.json();assert.equal(built.status,200,JSON.stringify(result));
    }
    const totalRecords=32+2046+272+statisticCount+32;
    assert.equal(result.complete,true);assert.equal(result.buildJob.processedCount,totalRecords);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM league_snapshot_records WHERE snapshot_id=?`).get(buildSnapshotId).count,totalRecords);
    if(optimized){
      assert.ok(buildCalls<=8,`server build calls: ${buildCalls}`);
      assert.ok(writeBatches>0&&batchedStatements>writeBatches,'large snapshot payloads share bounded D1 transactions');
    }
    t.diagnostic(`snapshot write statements=${writeStatements}, D1 write round trips=${writeStatements-batchedStatements+writeBatches}`);
    assert.equal(planWrites,1,'Statistics are assembled and stored once across all build checkpoints.');
    assert.ok(planReads>=3,'Later statistics checkpoints reuse the retained plan.');
    assert.equal(result.snapshot.weekIndex,1);assert.equal(result.snapshot.counts.games,272);
    assert.equal(result.snapshot.manifest.scheduleHorizon.week,18);assert.equal(result.snapshot.manifest.discordScheduleTransition.reason,'initial-import');
    assert.equal(sqlite.prepare('SELECT COUNT(*) count FROM league_active_snapshots').get().count,0);
    // Compact reporting works with only this run's state; it must not need a
    // fresh export readiness report, which this isolated fixture doesn't have.
    const reported=await candidateImport(context({action:'report-phase',compact:true,runId:'candidate-full',
      phase:'build-candidate',ok:true,candidateSnapshotId:buildSnapshotId}));
    const reportBody=await reported.json();
    assert.equal(reported.status,200,JSON.stringify(reportBody));
    assert.equal(reportBody.run.currentPhase,'validate-candidate');
    assert.equal(reportBody.source,undefined);
    const crossTenant=await candidateImport(context({action:'report-phase',compact:true,runId:'another-league-run',phase:'build-candidate'}));
    assert.equal(crossTenant.status,404);
    const snapshotId=result.snapshot.snapshotId;
    let validated=await (await validateSnapshot(context({action:'validate-start',snapshotId}))).json();
    let validationCalls=0;
    for(let i=0;i<40&&!validated.complete;i++){
      validated=await (await validateSnapshot(context({action:'validate-next',snapshotId,batches:4,limit:optimized?2000:500}))).json();
      validationCalls++;
    }
    if(optimized)assert.ok(validationCalls<=3);
    t.diagnostic(JSON.stringify({optimized,totalRecords,buildCalls,validationCalls}));
    assert.equal(validated.complete,true,JSON.stringify(validated));assert.equal(validated.report.errorCount,0);
    sqlite.prepare(`INSERT INTO league_active_snapshots (league_id,snapshot_id,activated_by) VALUES ('league-1',?,'commissioner-1')`).run(snapshotId);
    const competitionContext={db,request:context({}).request,league:{id:'league-1',slug:'fgc'},session:{user:{id:'commissioner-1'},membership:{role:'commissioner'}}};
    const competition=await executeCompetitionAction(competitionContext,{action:'open-confidence-window',startWeek:1,endWeek:18});
    assert.equal(competition.context.currentWeek,1);assert.equal(competition.games.length,272);
    assert.equal(competition.confidence.openWeeks.length,18);
    assert.equal(new Set(competition.games.map(g=>g.weekIndex)).size,18);
    const prior=sqlite.prepare(`SELECT * FROM league_snapshot_records WHERE snapshot_id=? AND domain='games'`).all(snapshotId);
    const original=JSON.parse(prior.find(r=>JSON.parse(r.data_json).week_index===2).data_json);
    const selected=competition.games.find(g=>g.id===original.external_id);
    await executeCompetitionAction(competitionContext,{action:'save-confidence-pick',gameId:selected.id,selectedTeamId:selected.homeTeamId,confidenceValue:1});
    const picksBefore=sqlite.prepare('SELECT * FROM confidence_pool_picks').all();
    const refreshed={...original,external_id:'renumbered',status:'completed',home_score:21,away_score:14};
    const history=candidateScheduleCarryForward([refreshed],prior,{seasonYear:2026});
    assert.equal(history.records.length,272);assert.equal(history.retained,271);
    const updated=history.records.find(g=>g.external_id===original.external_id);
    assert.equal(updated.home_score,21);assert.equal(updated.source_game_external_id,'renumbered');
    assert.deepEqual(sqlite.prepare('SELECT * FROM confidence_pool_picks').all(),picksBefore);
    assert.equal(history.records.some(g=>g.external_id===picksBefore[0].game_id),true);
    assert.equal(candidateMergedPeriodCoverage(history.records,[]).gamePeriods.at(-1).week,18);
    assert.equal(scheduleAdvanceDecision({id:snapshotId,season_year:2026,week_index:1,manifest_json:JSON.stringify(result.snapshot.manifest)},{period:canonicalSchedulePeriod({stage:'reg',week:2}),proof,seasonYear:2026}).allowed,true);
    assert.equal(coverage.currentPeriodProof.status,'proven');
    // Run an actual offseason candidate after the regular-season snapshot.
    // No current-week game/stat routes exist; all season history must survive.
    const offseasonProof={status:'proven',source:'current-state-metadata',period:canonicalSchedulePeriod({stage:'offseason',week:2})};
    const offseasonCoverage=candidateSourceCoverage({sourceMarkers:{currentPeriod:offseasonProof,eaCollection:{complete:true}},datasetInventory:[]});
    assert.equal(offseasonCoverage.currentWeekStatus,'not-applicable');
    sqlite.exec(`INSERT INTO companion_statistics_mapping_runs (id,league_id,discovery_session_id) VALUES ('off-stats','league-1','capture-1');
      INSERT INTO companion_schedule_mapping_runs (id,league_id,discovery_session_id,source_route_summary) VALUES ('off-games','league-1','capture-1','Offseason');
      INSERT INTO companion_canonical_players_preview (mapping_run_id,league_id,external_id,display_name,source_record_json)
        VALUES ('players-run','league-1','free-off','Free Agent','{"isFreeAgent":true}');`);
    // A late-season row is the regression case for the reset offseason counter.
    sqlite.prepare(`INSERT INTO league_snapshot_records (league_id,snapshot_id,domain,external_id,data_json)
      VALUES ('league-1',?,'statistics','late-season',?)`).run(snapshotId,JSON.stringify({external_key:'late-season',stage:'regular-season',week_index:18,player_external_id:'player-1',team_external_id:'team-1'}));
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,created_by_user_id,source_counts_json,active_snapshot_id_before,team_mapping_run_id,player_mapping_run_id,schedule_mapping_run_id,statistics_mapping_run_id)
      VALUES ('candidate-off','league-1','destination-full','capture-1','fingerprint-off','running','build-candidate','commissioner-1',?,?,'teams-run','players-run','off-games','off-stats')`).run(JSON.stringify({sourceCoverage:offseasonCoverage}),snapshotId);
    let offResponse=await buildSnapshot(context({action:'start',candidateImportRunId:'candidate-off'}));
    let off=await offResponse.json();assert.equal(offResponse.status,200,JSON.stringify(off));
    const offId=off.snapshot.snapshotId;
    for(let i=0;i<30&&!off.complete;i++){
      offResponse=await buildSnapshot(context({action:'next',limit:4000,candidateImportRunId:'candidate-off',snapshotId:offId}));
      off=await offResponse.json();assert.equal(offResponse.status,200,JSON.stringify(off));
    }
    assert.equal(off.complete,true);
    assert.equal(off.snapshot.manifest.currentPeriod.stage,'offseason');
    assert.equal(off.snapshot.counts.games,272);
    assert.equal(off.snapshot.counts.statistics,statisticCount+1);
    assert.equal(off.snapshot.counts.players,2047);
    assert.equal(off.snapshot.manifest.discordScheduleTransition.reason,'offseason-no-matchups');
    assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM league_snapshot_records WHERE snapshot_id=? AND external_id='late-season'`).get(offId).n,1);
    assert.equal(sqlite.prepare(`SELECT snapshot_id FROM league_active_snapshots WHERE league_id='league-1'`).get().snapshot_id,snapshotId);
    let offValidated=await (await validateSnapshot(context({action:'validate-start',snapshotId:offId}))).json();
    for(let i=0;i<30&&!offValidated.complete;i++)offValidated=await (await validateSnapshot(context({action:'validate-next',snapshotId:offId,batches:4,limit:2000}))).json();
    assert.equal(offValidated.complete,true,JSON.stringify(offValidated));
    assert.equal(offValidated.report.errorCount,0,JSON.stringify(offValidated.report));
    // Preseason refresh keeps regular-season history and rosters but discards
    // old preseason games/statistics, including records carried from a prior import.
    sqlite.prepare(`INSERT INTO league_snapshot_records(league_id,snapshot_id,domain,external_id,data_json)
      VALUES('league-1',?,'games','pre-game',?)`).run(snapshotId,JSON.stringify({external_id:'pre-game',stage:'preseason',week_index:1}));
    sqlite.prepare(`INSERT INTO league_snapshot_records(league_id,snapshot_id,domain,external_id,data_json)
      VALUES('league-1',?,'statistics','pre-stat',?)`).run(snapshotId,JSON.stringify({external_key:'pre-stat',stage:'preseason',week_index:1}));
    const preCoverage=candidateSourceCoverage({sourceMarkers:{currentPeriod:{status:'proven',source:'current-state-metadata',period:canonicalSchedulePeriod({stage:'preseason',week:1})},eaCollection:{complete:true}},datasetInventory:[]});
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs(id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,created_by_user_id,source_counts_json,active_snapshot_id_before,team_mapping_run_id,player_mapping_run_id,schedule_mapping_run_id,statistics_mapping_run_id)
      VALUES('candidate-pre','league-1','destination-full','capture-1','fingerprint-pre','running','build-candidate','commissioner-1',?,?,'teams-run','players-run','off-games','off-stats')`).run(JSON.stringify({sourceCoverage:preCoverage}),snapshotId);
    let pre=await (await buildSnapshot(context({action:'start',candidateImportRunId:'candidate-pre'}))).json();
    const preId=pre.snapshot.snapshotId;
    for(let i=0;i<30&&!pre.complete;i++)pre=await (await buildSnapshot(context({action:'next',limit:4000,candidateImportRunId:'candidate-pre',snapshotId:preId}))).json();
    assert.equal(pre.complete,true);assert.equal(pre.snapshot.counts.games,272);assert.equal(pre.snapshot.counts.players,2047);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) n FROM league_snapshot_records WHERE snapshot_id=? AND external_id IN ('pre-game','pre-stat')`).get(preId).n,0);
    let preValidated=await (await validateSnapshot(context({action:'validate-start',snapshotId:preId}))).json();
    for(let i=0;i<30&&!preValidated.complete;i++)preValidated=await (await validateSnapshot(context({action:'validate-next',snapshotId:preId,batches:4,limit:2000}))).json();
    assert.equal(preValidated.report.errorCount,0,JSON.stringify(preValidated.report));
    assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length,0);
  }finally{sqlite.close()}
});

test('candidate phase contract is bounded, measurable, and retryable', () => {
  assert.deepEqual(CANDIDATE_IMPORT_PHASES, [
    'analyze-source','classify-captures','map-teams','map-players','map-schedule',
    'map-statistics','build-candidate','validate-candidate','preview-ready'
  ]);
  assert.equal(nextCandidatePhase('map-players'),'map-schedule');
  assert.equal(nextCandidatePhase('preview-ready'),null);
  assert.equal(candidateProgress(0,'running'),0);
  assert.equal(candidateProgress(4,'running'),50);
  assert.equal(candidateProgress(8,'preview-ready'),100);
  assert.deepEqual(candidateRetryGuidance('map-statistics','Route failed'),{
    safeToRetry:true,resumeFromPhase:'map-statistics',message:'Route failed',activeSnapshotPreserved:true
  });
});

test('blocked or missing Free Agents remain rostered-player-only, never zero', () => {
  assert.equal(candidateCompleteness('blocked'),'rostered-players-only');
  assert.equal(candidateCompleteness('missing'),'rostered-players-only');
  assert.equal(candidateCompleteness('empty-confirmed'),'complete');
  assert.equal(candidateCompleteness('located'),'complete');
});

test('Week 9 source coverage is explicit and gaps after the active snapshot are never hidden', () => {
  const report={
    sourceMarkers:{week:{expected:'9',observed:['9']}},
    datasetInventory:[
      {datasetType:'schedule',routePath:'xbsx/742482/week/reg/9/schedules'},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/9/passing'},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/9/defense'}
    ]
  };
  const gap=candidateSourceCoverage(report,7);
  assert.equal(gap.currentWeek,9);
  assert.equal(gap.currentWeekStatus,'covered');
  assert.equal(gap.continuityStatus,'gap-detected');
  assert.equal(gap.importMode,'forward');
  assert.deepEqual(gap.missingWeeks,[8]);
  assert.deepEqual(candidateCoverageWarnings(gap),[
    'Week coverage gap after active Week 7: missing Week 8.'
  ]);

  const continuous=candidateSourceCoverage({
    ...report,
    datasetInventory:[
      {datasetType:'schedule',routePath:'xbsx/742482/week/reg/8/schedules'},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/8/passing'},
      ...report.datasetInventory
    ]
  },7);
  assert.equal(continuous.continuityStatus,'continuous');
  assert.deepEqual(continuous.missingWeeks,[]);
});

test('an older fully covered week is classified as a safe historical backfill, not a live rollback', () => {
  const coverage=candidateSourceCoverage({
    sourceMarkers:{week:{expected:'8',observed:['8']}},
    datasetInventory:[
      {datasetType:'schedule',routePath:'xbsx/742482/week/reg/8/schedules'},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/8/passing'}
    ]
  },9);
  assert.equal(coverage.currentWeek,8);
  assert.equal(coverage.activeWeek,9);
  assert.equal(coverage.currentWeekStatus,'covered');
  assert.equal(coverage.continuityStatus,'historical-backfill');
  assert.equal(coverage.importMode,'historical-backfill');
  assert.deepEqual(candidateCoverageWarnings(coverage),[
    'Historical Regular Season Week 8 will be backfilled while preserving the active Regular Season Week 9 teams, players, rosters, standings, and live-week position.'
  ]);
});

test('retained coverage keeps preseason and regular-season weeks distinct', () => {
  const datasetInventory=[];
  for(const [stage,week] of [['pre',1],['pre',2],['reg',1],['reg',8]]){
    datasetInventory.push(
      {datasetType:'schedule',routePath:`xbsx/742482/week/${stage}/${week}/schedules`},
      {datasetType:'statistics',routePath:`xbsx/742482/week/${stage}/${week}/passing`}
    );
  }
  const coverage=candidateSourceCoverage({datasetInventory},9);
  assert.equal(coverage.importMode,'historical-backfill');
  assert.deepEqual(coverage.completePeriods.map(period=>period.key),[
    'preseason:1','preseason:2','regular-season:1','regular-season:8'
  ]);
  assert.equal(coverage.currentPeriod.key,'regular-season:8');
  assert.match(candidateCoverageWarnings(coverage)[0],/4 retained periods from Preseason Week 1 through Regular Season Week 8/);
});

test('capture route is authoritative over zero-based Madden schedule payload week metadata', () => {
  assert.deepEqual(candidateNormalizePeriod({
    external_id:'week-8-game',stage:'regular-season',week_index:7,
    source_route_path:'xbsx/742482/week/reg/8/schedules'
  }),{
    external_id:'week-8-game',stage:'regular-season',week_index:8,
    source_route_path:'xbsx/742482/week/reg/8/schedules'
  });
});

test('non-empty All Weeks sentinel routes resolve payload Week 10 while empty placeholders remain harmless', () => {
  assert.deepEqual(resolveMaddenPeriod('xbsx/742482/week/reg/0/schedules',[
    {gameId:'game-10',stageIndex:1,weekIndex:9}
  ]),{
    stage:'regular-season',week:10,key:'regular-season:10',source:'payload-sentinel',
    playable:true,sentinel:true,placeholder:false,rawStageIndex:1,rawWeekIndex:9,
    routeStage:'regular-season',routeWeek:0
  });
  assert.deepEqual(resolveMaddenPeriod('xbsx/742482/week/reg/0/passing',[]),{
    stage:'regular-season',week:0,key:'regular-season:0',source:'empty-placeholder',
    playable:false,sentinel:true,placeholder:true
  });
  assert.equal(resolveMaddenPeriod('xbsx/742482/week/reg/9/schedules',[
    {stageIndex:1,weekIndex:0}
  ]).week,9);

  const coverage=candidateSourceCoverage({
    sourceMarkers:{week:{expected:'10',observed:['10']}},
    datasetInventory:[
      {datasetType:'schedule',routePath:'xbsx/742482/week/reg/0/schedules',recordCount:14,
        canonicalStage:'regular-season',canonicalWeek:10,periodSource:'payload-sentinel'},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/0/passing',recordCount:6,
        canonicalStage:'regular-season',canonicalWeek:10,periodSource:'payload-sentinel'},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/0/kicking',recordCount:0,
        canonicalStage:null,canonicalWeek:null,periodSource:'empty-placeholder',placeholder:true}
    ]
  },9);
  assert.equal(coverage.currentPeriod.key,'regular-season:10');
  assert.equal(coverage.currentWeekStatus,'covered');
  assert.equal(coverage.importMode,'forward');
  assert.deepEqual(coverage.partialPeriods,[]);
});

test('All Weeks coverage and statistics mapping ignore proven-empty future placeholders without hiding malformed data',()=>{
  const datasetInventory=[{
    datasetType:'schedule',routePath:'xbsx/742482/week/reg/0/schedules',recordCount:272,
    periodSource:'payload-schedule-aggregate',canonicalPeriods:Array.from({length:18},(_,index)=>({
      stage:'regular-season',week:index+1,key:`regular-season:${index+1}`
    }))
  },{
    datasetType:'statistics',routePath:'xbsx/742482/week/reg/1/passing',recordCount:32
  }];
  for(let week=2;week<=18;week++)datasetInventory.push({
    datasetType:'statistics',routePath:`xbsx/742482/week/reg/${week}/passing`,recordCount:0
  });
  const coverage=candidateSourceCoverage({datasetInventory});
  assert.equal(coverage.currentPeriod.key,'regular-season:1');
  assert.deepEqual(coverage.statisticsPeriods.map(period=>period.key),['regular-season:1']);
  assert.deepEqual(coverage.completePeriods.map(period=>period.key),['regular-season:1']);
  assert.equal(coverage.futureSchedulePeriods.length,17);
  assert.deepEqual(candidateCoverageWarnings(coverage),[]);

  const empty={captureUsable:false,candidateAudit:[{recordCount:0,reason:'no-stat-object-collection'}]};
  const malformed={captureUsable:false,candidateAudit:[{recordCount:4,reason:'collection-does-not-look-like-player-statistics'}]};
  assert.equal(statisticsRouteOptionalEmpty(empty,{stage:'reg',week:1},{completedRegularWeek:23,sourceCoverage:coverage}),true);
  assert.equal(statisticsRouteOptionalEmpty(empty,{stage:'reg',week:18},{completedRegularWeek:23,sourceCoverage:coverage}),true);
  assert.equal(statisticsRouteOptionalEmpty(malformed,{stage:'reg',week:18},{completedRegularWeek:23,sourceCoverage:coverage}),false);
});

test('candidate coverage keeps future cumulative team summaries outside the proven Week 1 snapshot',()=>{
  const currentPeriod={stage:'regular-season',week:1,key:'regular-season:1'};
  const datasetInventory=[{
    datasetType:'schedule',routePath:'xbsx/742482/week/reg/0/schedules',recordCount:272,
    periodSource:'payload-schedule-aggregate',canonicalPeriods:Array.from({length:18},(_,index)=>(
      {stage:'regular-season',week:index+1,key:`regular-season:${index+1}`}
    ))
  }];
  for(let week=1;week<=18;week++)datasetInventory.push({
    datasetType:'statistics',routePath:`xbsx/742482/week/reg/${week}/passing`,recordCount:0
  });
  datasetInventory.push({
    datasetType:'statistics',routePath:'xbsx/742482/week/reg/2/team',recordCount:32
  });
  const coverage=candidateSourceCoverage({
    sourceMarkers:{currentPeriod:{status:'proven',period:currentPeriod,source:'empty-opening-statistics-period'}},
    datasetInventory
  });
  assert.equal(coverage.currentPeriod.key,'regular-season:1');
  assert.deepEqual(coverage.statisticsPeriods.map(period=>period.key),['regular-season:1']);
  assert.deepEqual(coverage.completePeriods.map(period=>period.key),['regular-season:1']);
  assert.equal(statisticsRouteOutsideCandidateScope(
    {captureUsable:true,resolvedPeriod:{...currentPeriod,playable:true}},
    {stage:'reg',week:2},{sourceCoverage:coverage}
  ),true);
  assert.equal(authoritativeStatisticsPeriod(
    {resolvedPeriod:{...currentPeriod,playable:true}},{stage:'reg',week:2}
  ).key,'regular-season:2');
  assert.equal(authoritativeStatisticsPeriod(
    {resolvedPeriod:{...currentPeriod,playable:true}},{stage:'reg',week:0}
  ).key,'regular-season:1');
  assert.equal(statisticsRouteOutsideCandidateScope(
    {captureUsable:false},{stage:'reg',week:1},{sourceCoverage:coverage}
  ),false);
});

test('candidate fingerprints share one mapping revision across preview and start paths', () => {
  assert.equal(CANDIDATE_MAPPING_REVISION,'retained-full-source-selection-v15');
  assert.equal(
    candidateSourceFingerprintMaterial('report','capture','identity','destination'),
    'report:capture:identity:destination:retained-full-source-selection-v15'
  );
  assert.match(candidateSourceFingerprintMaterial('report','capture','identity','destination','snapshot-1'),/:snapshot-1$/);
});

test('unchanged weekly stats cannot hide new roster, team or Free Agent exports',async()=>{
  const retained=[{route_path:'xbsx/league/leagueteams',payload_hash:'teams-1',byte_length:100},
    {route_path:'xbsx/league/team/1/roster',payload_hash:'roster-1',byte_length:100},
    {route_path:'xbsx/league/freeagents',payload_hash:'free-agents-1',byte_length:100}];
  const db={prepare(sql){assert.match(sql,/madden_discovery_session_captures/);return{bind(league,session){assert.equal(league,'league-1');assert.equal(session,'latest-approved');return{async all(){return{results:retained};}};}};}};
  const fingerprint=()=>sourceFingerprint(db,'league-1',{session_id:'latest-approved',report_hash:'same-report-shape'},
    {franchise_season_id:'season-1'},{id:'destination-1'},{digest:'unchanged-weekly-schedule-and-statistics'});
  let previous=await fingerprint();assert.equal(await fingerprint(),previous,'an unchanged export remains idempotent');
  for(const row of retained){row.payload_hash+='-changed';const changed=await fingerprint();assert.notEqual(changed,previous,`${row.route_path} must be importable`);assert.equal(await fingerprint(),changed);previous=changed;}
});

test('candidate start uses the preview fingerprint and imports changed rosters when weekly routes are unchanged',async()=>{
  const fixture=await completedImportRetryFixture();
  try{
    const {sqlite}=fixture;
    const inventory=[
      {datasetType:'schedule',routePath:'xbsx/742482/week/reg/1/schedules',recordCount:16},
      {datasetType:'statistics',routePath:'xbsx/742482/week/reg/1/passing',recordCount:0}
    ];
    const markers={currentPeriod:{status:'proven',source:'current-state-metadata',
      period:{stage:'regular-season',week:1,key:'regular-season:1'}}};
    sqlite.prepare(`UPDATE madden_discovery_reports SET source_markers_json=?,dataset_inventory_json=?,
      requirement_results_json='{"players":{"recordCount":2}}',generated_at='2090-01-01T00:00:00.000Z'
      WHERE id='report-retry'`).run(JSON.stringify(markers),JSON.stringify(inventory));
    const retain=sqlite.prepare(`INSERT INTO companion_route_captures
      (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key)
      VALUES (?,'league-1',?,?,'POST',100,?,?)`);
    const link=sqlite.prepare(`INSERT INTO madden_discovery_session_captures
      (league_id,session_id,capture_id,route_path,observed_at)
      VALUES ('league-1',?,?,?,'2090-01-01T00:00:00.000Z')`);
    const captures=[['weekly-schedule',inventory[0].routePath],['weekly-stats',inventory[1].routePath],
      ['roster-original','xbsx/742482/team/1/roster']];
    for(const [id,route] of captures){
      retain.run(id,'capture-1',route,`hash-${id}`,`objects/${id}`);
      link.run('capture-1',id,route);
    }
    const invoke=async(action)=>{
      const context={...fixture.context,request:new Request('https://franchisehq.app/api/leagues/fgc/companion/candidate-import',{
        method:action?'POST':'GET',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${fixture.token}`},
        ...(action?{body:JSON.stringify({action})}:{})
      })};
      const response=await(action?candidateImport(context):getCandidateImport(context));
      const payload=await response.json();
      assert.equal(response.status,200,JSON.stringify(payload));
      return payload;
    };
    const initialPreview=await invoke(),initial=await invoke('start');
    assert.equal(initial.run.sourceFingerprint,initialPreview.source.sourceFingerprint);
    assert.equal(initial.source.sourceFingerprint,initialPreview.source.sourceFingerprint);
    assert.deepEqual(new Set(initial.run.sourceCounts.sourceCaptureIds),new Set(['weekly-schedule','weekly-stats']));
    const duplicate=await invoke('start');
    assert.equal(duplicate.reused,true);
    assert.equal(duplicate.run.id,initial.run.id);
    sqlite.prepare(`INSERT INTO madden_discovery_sessions
      (id,league_id,token_hash,status,expires_at)
      VALUES ('ea_weekly_changed','league-1','changed-weekly-token','passed','2099-01-01T00:00:00.000Z')`).run();
    sqlite.prepare(`INSERT INTO madden_discovery_reports
      (id,league_id,session_id,status,report_hash,source_markers_json,dataset_inventory_json,requirement_results_json,generated_at)
      SELECT 'report-roster-changed',league_id,'ea_weekly_changed',status,report_hash,source_markers_json,
        dataset_inventory_json,requirement_results_json,'2091-01-01T00:00:00.000Z'
      FROM madden_discovery_reports WHERE id='report-retry'`).run();
    for(const [id,route] of captures.slice(0,2))link.run('ea_weekly_changed',id,route);
    retain.run('roster-changed','ea_weekly_changed',captures[2][1],'changed-roster-hash','objects/roster-changed');
    link.run('ea_weekly_changed','roster-changed',captures[2][1]);
    sqlite.prepare(`UPDATE companion_league_export_endpoints
      SET latest_ready_report_id='report-roster-changed' WHERE league_id='league-1'`).run();
    const changedPreview=await invoke(),changed=await invoke('start');
    assert.notEqual(changedPreview.source.sourceFingerprint,initialPreview.source.sourceFingerprint);
    assert.equal(changed.run.sourceFingerprint,changedPreview.source.sourceFingerprint);
    assert.notEqual(changed.run.id,initial.run.id);
    assert.equal(changed.run.discoverySessionId,'ea_weekly_changed');
    assert.equal(changed.reused,false);
    assert.deepEqual(changed.run.sourceCounts.sourceCaptureIds,initial.run.sourceCounts.sourceCaptureIds);
    const repeated=await invoke('start');
    assert.equal(repeated.run.id,changed.run.id);
    assert.equal(repeated.reused,true);
    assert.equal(sqlite.prepare('SELECT snapshot_id FROM league_active_snapshots').get().snapshot_id,'snapshot-retry');
  }finally{fixture.sqlite.close();}
});

test('rosterless imports preserve players and contracts while safely rebasing changed Madden team IDs',async()=>{
  const sqlite=await database();
  try{
    sqlite.exec(`
      INSERT INTO league_memberships (id,league_id,user_id,role,active) VALUES ('membership-carry','league-1','commissioner-1','commissioner',1);
      INSERT INTO league_game_years (id,league_id,game_release,edition_year,display_name,status) VALUES ('year-carry','league-1','Madden NFL 27',27,'Madden NFL 27','active');
      INSERT INTO game_year_franchise_seasons (game_year_id,league_id,franchise_season_id) VALUES ('year-carry','league-1','season-2026');
      INSERT INTO companion_import_destinations (id,league_id,franchise_season_id,label,status,created_by_user_id,game_year_id) VALUES ('destination-carry','league-1','season-2026','Carry','active','commissioner-1','year-carry');
      INSERT INTO companion_route_captures (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key) VALUES ('league-info-carry','league-1','capture-1','xbsx/742482/leagueteams','POST',100,'hash-carry','carry/league-info');
      INSERT INTO madden_discovery_session_captures (session_id,league_id,capture_id,route_path) VALUES ('capture-1','league-1','league-info-carry','xbsx/742482/leagueteams');
      INSERT INTO companion_team_mapping_runs (id,league_id,discovery_session_id,source_capture_id,source_route_path,status,team_count) VALUES ('teams-carry','league-1','capture-1','league-info-carry','xbsx/742482/leagueteams','pending-preview',2);
      INSERT INTO companion_canonical_teams_preview (mapping_run_id,league_id,external_id,display_name,abbreviation,source_record_json) VALUES ('teams-carry','league-1','new-chi','Chicago Bears','CHI','{}'),('teams-carry','league-1','new-tb','Tampa Bay Buccaneers','TB','{}');
      INSERT INTO companion_player_mapping_runs (id,league_id,discovery_session_id,source_capture_id,source_route_path,status,player_count,rostered_count,free_agent_count,warning_count,warnings_json) VALUES ('players-active','league-1','capture-1','league-info-carry','prior-rosters','superseded',2,2,0,1,'["Free Agent roster was captured but is blocked upstream."]');
      INSERT INTO league_snapshots (id,league_id,status,season_year,week_index,team_count,player_count,game_count,statistic_count,standing_count,warnings_json,manifest_json,validation_status) VALUES ('snapshot-active','league-1','active',2026,1,2,2,1,1,2,'[]','{"sources":{"playerMappingRunId":"players-active"}}','ready');
      INSERT INTO game_year_snapshots (game_year_id,league_id,snapshot_id,snapshot_status) VALUES ('year-carry','league-1','snapshot-active','active');
      INSERT INTO league_active_snapshots (league_id,snapshot_id,activated_by) VALUES ('league-1','snapshot-active','commissioner-1');
      INSERT INTO companion_candidate_import_runs (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,candidate_snapshot_id,active_snapshot_id_after,created_by_user_id) VALUES ('run-active','league-1','destination-carry','capture-1','fingerprint-active','preview-ready','preview-ready','snapshot-active','snapshot-active','commissioner-1');
    `);
    for(const team of [
      {external_id:'old-chi',display_name:'Chicago Bears',abbreviation:'CHI'},
      {external_id:'old-tb',display_name:'Tampa Bay Buccaneers',abbreviation:'TB'}
    ])sqlite.prepare(`INSERT INTO league_snapshot_records
      (snapshot_id,league_id,domain,external_id,data_json) VALUES ('snapshot-active','league-1','teams',?,?)`)
      .run(team.external_id,JSON.stringify(team));
    const activePlayers=[
      {external_id:'player-1',team_external_id:'old-chi',display_name:'Player One',position:'QB',cap_hit:5000000,ratings_json:'{}',source_record_json:'{"contractSalary":5000000}'},
      {external_id:'player-2',team_external_id:'old-tb',display_name:'Player Two',position:'HB',cap_hit:12000000,ratings_json:'{}',source_record_json:'{"contractSalary":12000000}'}
    ];
    for(const player of activePlayers)sqlite.prepare(`INSERT INTO league_snapshot_records
      (snapshot_id,league_id,domain,external_id,data_json) VALUES ('snapshot-active','league-1','players',?,?)`)
      .run(player.external_id,JSON.stringify(player));
    const requirements={
      teams:{status:'located',recordCount:2,routes:['xbsx/742482/leagueteams']},
      'team-rosters':{status:'missing',recordCount:0,routes:[]},
      players:{status:'missing',recordCount:0,routes:[],assignmentEvidence:{canBuildRosteredPlayerPreview:false}},
      'free-agents':{status:'missing',recordCount:0,routes:[]},
      standings:{status:'located',recordCount:2,routes:['xbsx/742482/standings']},
      schedule:{status:'located',recordCount:1,routes:['xbsx/742482/week/reg/2/schedules']},
      statistics:{status:'located',recordCount:1,routes:['xbsx/742482/week/reg/2/passing']}
    };
    const markers={sourceFranchiseId:{expected:'742482',observed:['742482'],status:'matched'},season:{expected:'1',observed:['1'],status:'matched'}};
    sqlite.prepare(`INSERT INTO madden_discovery_reports
      (id,league_id,session_id,status,route_count,capture_count,total_bytes,source_markers_json,
       source_verification_json,dataset_inventory_json,field_inventory_json,relationship_inventory_json,
       requirement_results_json,free_agent_evidence_json,sanitized_fixture_json,report_hash)
      VALUES ('report-carry','league-1','capture-1','passed',4,4,400,?,'{"passed":true}','[]','[]','[]',?,'{"status":"missing","recordCount":0}','{}','report-hash-carry')`)
      .run(JSON.stringify(markers),JSON.stringify(requirements));
    const db=d1(sqlite);
    const report=sqlite.prepare(`SELECT * FROM madden_discovery_reports WHERE id='report-carry'`).get();
    const eligibility=await rosterCarryForwardEligibility(db,'league-1',report);
    assert.equal(eligibility.eligible,true,JSON.stringify(eligibility));
    assert.equal(eligibility.freeAgentStatus,'blocked');
    assert.equal(eligibility.freeAgentCount,null);
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs
      (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,
       source_counts_json,active_snapshot_id_before,team_mapping_run_id,created_by_user_id)
      VALUES ('run-carry','league-1','destination-carry','capture-1','fingerprint-carry','running','map-players',?,'snapshot-active','teams-carry','commissioner-1')`)
      .run(JSON.stringify({rosterCarryForward:eligibility}));
    const token='carry-session';
    sqlite.prepare(`INSERT INTO sessions (id,user_id,session_token_hash,expires_at) VALUES ('session-carry','commissioner-1',?,'2099-01-01T00:00:00.000Z')`).run(await hashToken(token));
    const env={DB:db,FRANCHISE_HQ_DB:db,COMPANION_EXPORTS:{get:async()=>null}};
    const context={request:new Request('https://franchisehq.app/api/leagues/fgc/companion/map-players',{method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},body:JSON.stringify({compact:true,discoverySessionId:'capture-1',candidateImportRunId:'run-carry'})}),params:{leagueSlug:'fgc'},env};
    const response=await mapPlayers(context),payload=await response.json();
    assert.equal(response.status,200,JSON.stringify(payload));
    assert.equal(payload.rosterCarryForward.sourceSnapshotId,'snapshot-active');
    assert.deepEqual(payload.rosterCarryForward.teamIdentityRebase,{
      proof:'complete-one-to-one-team-identity',sourceTeamCount:2,destinationTeamCount:2,
      remappedTeamCount:2,rosterAssignmentCount:2,remappedAssignmentCount:2,
      assignmentsUnchanged:true,sourcePlayerRecordsUnchanged:true
    });
    assert.equal(payload.mappingRun.playerCount,2);
    assert.match(payload.mappingRun.sourceRoutePath,/carried-forward:snapshot-active/);
    const copied=sqlite.prepare(`SELECT external_id,team_external_id,cap_hit,source_record_json
      FROM companion_canonical_players_preview WHERE mapping_run_id=? ORDER BY external_id`).all(payload.mappingRun.id);
    assert.deepEqual(copied.map(row=>({...row})),activePlayers.map((player,index)=>({
      external_id:player.external_id,team_external_id:index?'new-tb':'new-chi',cap_hit:player.cap_hit,
      source_record_json:player.source_record_json
    })));
    const storedCarry=JSON.parse(sqlite.prepare(`SELECT source_counts_json FROM companion_candidate_import_runs WHERE id='run-carry'`).get().source_counts_json).rosterCarryForward;
    assert.equal(storedCarry.teamIdentityRebase.remappedTeamCount,2);
  }finally{sqlite.close()}
});

test('roster carry-forward refuses ambiguous or incomplete team identity rebases',()=>{
  const players=[{external_id:'player-1',team_external_id:'old-chi'}];
  const source=[{external_id:'old-chi',display_name:'Chicago Bears',abbreviation:'CHI'}];
  assert.throws(()=>rebaseCarriedRoster(players,source,[]),/same number of teams/);
  assert.throws(()=>rebaseCarriedRoster(
    [{external_id:'player-1',team_external_id:'unknown-team'}],source,
    [{external_id:'new-chi',display_name:'Chicago Bears',abbreviation:'CHI'}]
  ),/unknown team/);
  assert.throws(()=>rebaseCarriedRoster(players,[...source,{external_id:'old-tb',display_name:'Tampa Bay Buccaneers',abbreviation:'TB'}],[
    {external_id:'new-chi-1',display_name:'Chicago Bears',abbreviation:'CHI'},
    {external_id:'new-chi-2',display_name:'Chicago Bears',abbreviation:'CHI'}
  ]),/unique identity match/);
  assert.throws(()=>rebaseCarriedRoster(players,source,[
    {external_id:'old-chi',display_name:'Tampa Bay Buccaneers',abbreviation:'TB'}
  ]),/identifies different teams/);
  assert.throws(()=>rebaseCarriedRoster(players,[...source,{external_id:'old-tb',display_name:'Tampa Bay Buccaneers',abbreviation:'TB'}],[
    {external_id:'new-team',display_name:'Chicago Bears',abbreviation:'CHI'},
    {external_id:'new-team',display_name:'Tampa Bay Buccaneers',abbreviation:'TB'}
  ]),/missing or duplicate team ID/);
});

test('ordinary Week 10 schedule routes outrank duplicate All Weeks sentinel games regardless of arrival order', () => {
  const sentinel={
    externalId:'545784005',stage:'regular-season',weekIndex:10,homeScore:0,awayScore:0,status:'1',
    sourceRoutePath:'xbsx/742482/week/reg/0/schedules'
  };
  const authoritative={
    externalId:'545784005',stage:'regular-season',weekIndex:10,homeScore:24,awayScore:17,status:'completed',
    sourceRoutePath:'xbsx/742482/week/reg/10/schedules'
  };
  for(const games of [[sentinel,authoritative],[authoritative,sentinel]]){
    const warnings=[];
    const selected=selectAuthoritativeScheduleGames(games,warnings);
    assert.equal(selected.length,1);
    assert.equal(selected[0].sourceRoutePath,'xbsx/742482/week/reg/10/schedules');
    assert.equal(selected[0].homeScore,24);
    assert.equal(selected[0].status,'completed');
    assert.match(warnings[0],/remains authoritative|in favor of authoritative/);
  }
});

test('retained mappers preserve consecutive payload periods that reuse the same Week 0 routes', () => {
  const scheduleRoute='xbsx/742482/week/reg/0/schedules';
  const schedule=selectRetainedScheduleCaptures([
    {capture_id:'schedule-week-4',route_path:scheduleRoute,received_at:'2026-09-23T01:00:00.000Z'},
    {capture_id:'schedule-week-5',route_path:scheduleRoute,received_at:'2026-09-23T02:00:00.000Z'}
  ]);
  assert.deepEqual(schedule.map(item=>item.capture_id),['schedule-week-5','schedule-week-4']);

  const statisticsRoute='xbsx/742482/week/reg/0/passing';
  const statistics=selectAuthoritativeStatisticsCaptures([
    {capture_id:'stats-week-4',route_path:statisticsRoute,received_at:'2026-09-23T01:00:00.000Z',
      resolvedPeriod:{stage:'regular-season',week:4,key:'regular-season:4',playable:true}},
    {capture_id:'stats-week-5-old',route_path:statisticsRoute,received_at:'2026-09-23T01:30:00.000Z',
      resolvedPeriod:{stage:'regular-season',week:5,key:'regular-season:5',playable:true}},
    {capture_id:'stats-week-5',route_path:statisticsRoute,received_at:'2026-09-23T02:00:00.000Z',
      resolvedPeriod:{stage:'regular-season',week:5,key:'regular-season:5',playable:true}}
  ]);
  assert.deepEqual(statistics.map(item=>item.capture_id),['stats-week-4','stats-week-5']);
});

test('malformed Week 0 snapshot rows resolve from retained payload provenance and are not carried into Week 10', () => {
  const malformed={
    external_id:'stat-week-0-key',
    data_json:JSON.stringify({
      external_key:'stat-week-0-key',stage:'regular-season',week_index:0,
      source_route_path:'xbsx/742482/week/reg/0/passing',
      source_record_json:JSON.stringify({stageIndex:1,weekIndex:9,playerId:'player-1'})
    })
  };
  assert.equal(candidateNormalizePeriod(JSON.parse(malformed.data_json)).week_index,10);
  const merged=candidateHistoryCarryForward([], [malformed], {keyName:'external_key',currentWeek:10});
  assert.equal(merged.retained,0);
  assert.deepEqual(merged.records,[]);
});

test('a Week 9 candidate carries older active history forward without overriding fresh records', () => {
  const fresh=[
    {external_id:'game-week-9',week_index:9,status:'completed'},
    {external_id:'game-week-7',week_index:7,status:'completed',home_score:31}
  ];
  const prior=[
    {external_id:'game-week-7',data_json:JSON.stringify({external_id:'game-week-7',week_index:7,status:'scheduled'})},
    {external_id:'game-week-6',data_json:JSON.stringify({external_id:'game-week-6',week_index:6,status:'completed'})},
    {external_id:'game-week-9-old',data_json:JSON.stringify({external_id:'game-week-9-old',week_index:9,status:'scheduled'})}
  ];
  const merged=candidateHistoryCarryForward(fresh,prior,{keyName:'external_id',currentWeek:9});
  assert.equal(merged.retained,1);
  assert.deepEqual(merged.retainedWeeks,[6]);
  assert.equal(merged.records.length,3);
  assert.equal(merged.records.find(row=>row.external_id==='game-week-7').home_score,31);
  assert.equal(merged.records.some(row=>row.external_id==='game-week-9-old'),false);
});

test('historical backfill overlays only the selected earlier week and preserves all live-week records', () => {
  const prior=[
    {external_id:'game-7',data_json:JSON.stringify({external_id:'game-7',week_index:7,home_score:20})},
    {external_id:'game-8',data_json:JSON.stringify({external_id:'game-8',week_index:8,home_score:10})},
    {external_id:'game-9',data_json:JSON.stringify({external_id:'game-9',week_index:9,home_score:30})}
  ];
  const fresh=[
    {external_id:'game-8',week_index:8,home_score:24},
    {external_id:'game-8-new',week_index:8,home_score:17},
    {external_id:'game-9-stray',week_index:9,home_score:99},
    {external_id:'unscoped'}
  ];
  const merged=candidateHistoricalBackfill(fresh,prior,{
    keyName:'external_id',activeWeek:9,sourceWeeks:[8]
  });
  assert.equal(merged.applied,2);
  assert.equal(merged.rejected,2);
  assert.deepEqual(merged.appliedWeeks,[8]);
  assert.equal(merged.records.find(row=>row.external_id==='game-8').home_score,24);
  assert.equal(merged.records.find(row=>row.external_id==='game-9').home_score,30);
  assert.equal(merged.records.some(row=>row.external_id==='game-9-stray'),false);

  const weekly=candidateMergedWeekCoverage(
    [1,7,8,9].map(week=>({week_index:week})),
    [1,7,8,9].map(week=>({week_index:week})),
    9
  );
  assert.deepEqual(weekly.completeWeeks,[1,7,8,9]);
  assert.deepEqual(weekly.missingWeeks,[2,3,4,5,6]);
});

test('multi-period backfill composes preseason and regular-season history without moving live Week 9', () => {
  const prior=[
    {external_id:'live-9',data_json:JSON.stringify({external_id:'live-9',stage:'regular-season',week_index:9})}
  ];
  const periods=[['preseason',1],['preseason',2],['regular-season',1],['regular-season',8]];
  const fresh=periods.map(([stage,week])=>({
    external_id:`${stage}-${week}`,stage,week_index:week,
    source_route_path:`xbsx/742482/week/${stage==='preseason'?'pre':'reg'}/${week}/schedules`
  }));
  const merged=candidateHistoricalBackfill(fresh,prior,{
    keyName:'external_id',activeWeek:9,activePeriod:{stage:'regular-season',week:9},
    sourcePeriods:periods.map(([stage,week])=>({stage,week}))
  });
  assert.equal(merged.applied,4);
  assert.equal(merged.records.some(row=>row.external_id==='live-9'),true);
  assert.deepEqual(merged.appliedPeriods.map(period=>period.key),[
    'preseason:1','preseason:2','regular-season:1','regular-season:8'
  ]);
  const statistics=fresh.map(row=>({...row,external_key:`stat:${row.external_id}`}));
  const coverage=candidateMergedPeriodCoverage(merged.records,statistics,9);
  assert.deepEqual(coverage.completePeriods.map(period=>period.key),[
    'preseason:1','preseason:2','regular-season:1','regular-season:8'
  ]);
  assert.deepEqual(coverage.missingWeeks,[2,3,4,5,6,7,9]);
});

test('one private destination and one idempotent candidate run are enforced per source fingerprint', async () => {
  const db=await database();
  try{
    const destination=db.prepare(`INSERT INTO companion_import_destinations
      (id,league_id,franchise_season_id,label,created_by_user_id) VALUES (?,?,?,?,?)`);
    destination.run('destination-1','league-1','season-2026','2026 private candidate','commissioner-1');
    assert.throws(()=>destination.run(
      'destination-2','league-1','season-2026','Duplicate destination','commissioner-1'
    ),/UNIQUE constraint failed/i);

    const run=db.prepare(`INSERT INTO companion_candidate_import_runs
      (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,created_by_user_id)
      VALUES (?,?,?,?,?,?,?)`);
    run.run('candidate-1','league-1','destination-1','capture-1','report:identity:destination','running','commissioner-1');
    assert.throws(()=>run.run(
      'candidate-2','league-1','destination-1','capture-1','report:identity:destination','running','commissioner-1'
    ),/UNIQUE constraint failed/i);
    run.run('candidate-3','league-1','destination-1','capture-1','new-report:identity:destination','running','commissioner-1');
    assert.equal(db.prepare(`SELECT COUNT(*) count FROM companion_candidate_import_runs`).get().count,2);
    assert.equal(db.prepare(`SELECT season_year FROM franchise_seasons WHERE id='season-2026'`).get().season_year,2026);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    assert.throws(()=>db.prepare(`DELETE FROM franchise_seasons WHERE id='season-2026'`).run(),/FOREIGN KEY constraint failed/i);
  }finally{db.close()}
});

test('a forward Week 5 import composes the retained Week 4 export without advancing from Week 5 evidence', async () => {
  const route=(week,kind)=>`xbsx/742482/week/reg/${week}/${kind}`;
  const inventory=(path,kind,count,extra={})=>({routePath:path,
    datasetType:kind==='schedules'?'schedule':'statistics',recordCount:count,...extra});
  const entries=[
    ['week4-schedule',route(0,'schedules'),'schedules',16,
      {periodSource:'payload-sentinel',canonicalStage:'regular-season',canonicalWeek:4}],
    ['week4-stats',route(4,'passing'),'passing',843,{}],
    ['week5-schedule',route(5,'schedules'),'schedules',16,{}],
    ['week5-stats',route(5,'passing'),'passing',0,{}],
    ['future-week6',route(6,'passing'),'passing',20,{}]
  ];
  const captures=entries.map(([id,path,kind,count,extra])=>({
    id,route_path:path,payload_hash:`hash-${id}`,byte_length:100,
    collections_json:JSON.stringify([{count}]),observed_at:'2026-09-22T02:18:00.000Z',
    dataset_inventory_json:JSON.stringify([inventory(path,kind,count,extra)])
  }));
  const db={prepare:()=>({bind(){return this;},async all(){return{results:captures};}})};
  const report={generated_at:'2026-09-22T02:19:00.000Z',
    source_markers_json:JSON.stringify({currentPeriod:{status:'proven',source:'league-info',
      period:{stage:'regular-season',week:5}}}),
    dataset_inventory_json:JSON.stringify([
      inventory(route(5,'schedules'),'schedules',16),
      inventory(route(5,'passing'),'passing',0)
    ])};
  const identity={source_franchise_id:'742482',season_year:2027,
    season_created_at:'2026-09-01T00:00:00.000Z'};
  const active={season_year:2027,week_index:4,created_at:'2026-09-21 20:42:00',
    manifest_json:JSON.stringify({currentPeriod:{stage:'regular-season',week:4}})};
  const bundle=await retainedPeriodBundle(db,'league-1',report,identity,active);
  assert.equal(bundle.coverage.importMode,'forward');
  assert.equal(bundle.coverage.currentWeek,5);
  assert.equal(bundle.coverage.currentWeekStatus,'covered');
  assert.deepEqual(bundle.sourcePeriods.map(period=>period.key),['regular-season:4','regular-season:5']);
  assert.deepEqual(new Set(bundle.sourceCaptureIds),new Set([
    'week4-schedule','week4-stats','week5-schedule','week5-stats'
  ]));
});

test('a forward import retains both weeks when Madden reuses Week 0 route URLs', async () => {
  const route=kind=>`xbsx/742482/week/reg/0/${kind}`;
  const inventory=(kind,week,count)=>({
    routePath:route(kind),datasetType:kind==='schedules'?'schedule':'statistics',recordCount:count,
    periodSource:'payload-sentinel',canonicalStage:'regular-season',canonicalWeek:week
  });
  const captures=[
    ['week5-schedule','schedules',5,16,'2026-09-23T02:00:00.000Z'],
    ['week5-stats','passing',5,125,'2026-09-23T02:00:00.000Z'],
    ['week4-schedule','schedules',4,16,'2026-09-23T01:00:00.000Z'],
    ['week4-stats','passing',4,843,'2026-09-23T01:00:00.000Z']
  ].map(([id,kind,week,count,observed])=>({
    id,route_path:route(kind),payload_hash:`hash-${id}`,byte_length:100,
    collections_json:JSON.stringify([{count}]),observed_at:observed,
    dataset_inventory_json:JSON.stringify([inventory(kind,week,count)])
  }));
  const db={prepare:()=>({bind(){return this;},async all(){return{results:captures};}})};
  const report={generated_at:'2026-09-23T02:01:00.000Z',
    source_markers_json:JSON.stringify({currentPeriod:{status:'proven',source:'current-state-metadata',
      period:{stage:'regular-season',week:5}}}),
    dataset_inventory_json:JSON.stringify([inventory('schedules',5,16),inventory('passing',5,125)])};
  const identity={source_franchise_id:'742482',season_year:2027,
    season_created_at:'2026-09-01T00:00:00.000Z'};
  const active={season_year:2027,week_index:4,created_at:'2026-09-22 20:00:00',
    manifest_json:JSON.stringify({currentPeriod:{stage:'regular-season',week:4}})};

  const bundle=await retainedPeriodBundle(db,'league-1',report,identity,active);
  assert.equal(bundle.coverage.currentPeriod.key,'regular-season:5');
  assert.equal(bundle.coverage.importMode,'forward');
  assert.deepEqual(bundle.sourcePeriods.map(period=>period.key),['regular-season:4','regular-season:5']);
  assert.deepEqual(new Set(bundle.sourceCaptureIds),new Set([
    'week4-schedule','week4-stats','week5-schedule','week5-stats'
  ]));
});

test('populated re-exports replace one week, while empty re-exports preserve established stats and final scores', () => {
  const statistic=(external_key,week_index)=>({external_key,week_index,stage:'regular-season'});
  const prior=[1,3,4].map(week=>({external_id:`old-${week}`,
    data_json:JSON.stringify(statistic(`old-${week}`,week))}));
  const combined=candidateHistoryCarryForward([statistic('new-4',4)],prior,
    {keyName:'external_key',currentWeek:5,preserveEmptyCurrentWeek:true});
  assert.deepEqual(combined.records.map(item=>item.external_key).sort(),['new-4','old-1','old-3']);
  const empty=candidateHistoryCarryForward([],prior,{keyName:'external_key',
    currentWeek:4,preserveEmptyCurrentWeek:true});
  assert.equal(empty.retainedCurrentWeek,1);
  assert.equal(empty.records.some(item=>item.external_key==='old-4'),true);
  const game=(status,home_score,away_score)=>({external_id:'game-4',season_year:2027,
    stage:'regular-season',week_index:4,home_team_external_id:'H',away_team_external_id:'A',
    status,home_score,away_score});
  const games=candidateScheduleCarryForward([game('scheduled',0,0)],
    [game('completed',24,17)],{seasonYear:2027});
  assert.equal(games.records[0].status,'completed');
  assert.equal(games.records[0].home_score,24);
});

test('durable import selects the exact latest passed report rather than an older deduplicated capture timestamp',async()=>{
  const sqlite=await database();
  try{
    const token='durable-import-session';
    sqlite.prepare(`INSERT INTO league_memberships (id,league_id,user_id,role,active)
      VALUES (?,?,?,?,1)`).run('membership-durable','league-1','commissioner-1','commissioner');
    sqlite.prepare(`INSERT INTO sessions (id,user_id,session_token_hash,expires_at)
      VALUES (?,?,?,?)`).run('session-durable','commissioner-1',await hashToken(token),
      '2099-01-01T00:00:00.000Z');
    sqlite.prepare(`INSERT INTO madden_discovery_sessions
      (id,league_id,token_hash,status,expires_at,opened_by_user_id)
      VALUES (?,?,?,?,?,?)`).run('capture-durable','league-1','durable-capture-token-hash','passed',
      '2099-01-01T00:00:00.000Z','commissioner-1');
    sqlite.prepare(`INSERT INTO madden_discovery_reports
      (id,league_id,session_id,status,route_count,capture_count,total_bytes,source_markers_json,
       source_verification_json,dataset_inventory_json,field_inventory_json,relationship_inventory_json,
       requirement_results_json,free_agent_evidence_json,sanitized_fixture_json,report_hash,generated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('report-durable','league-1','capture-durable',
      'passed',10,10,1000,'{}','{}','[]','{}','{}','{}','{}','{}','report-hash-durable',
      '2090-01-01T00:00:00.000Z');
    sqlite.prepare(`UPDATE companion_league_export_endpoints SET
      latest_ready_report_id='report-durable' WHERE league_id='league-1'`).run();
    let sent=null;
    const binding=d1(sqlite);
    const response=await startImportJob({
      request:new Request('https://franchisehq.app/api/leagues/fgc/companion/import-job',{
        method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},
        body:JSON.stringify({retry:true,sourceFingerprint:'a'.repeat(64)})
      }),params:{leagueSlug:'fgc'},env:{DB:binding,FRANCHISE_HQ_DB:binding,
        FRANCHISE_IMPORT_WORKER:{fetch:async(_url,options)=>{
          sent=JSON.parse(options.body);
          return Response.json({ok:true,id:'workflow-durable-1'});
        }}}
    });
    assert.equal(response.status,200);
    assert.equal(sent.workflowKey,`capture-durable:${'a'.repeat(64)}`);
    assert.equal(sent.retry,true);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM server_import_delegations`).get().count,1);
  }finally{sqlite.close();}
});

async function completedImportRetryFixture(){
  const sqlite=await database(),token='completed-import-retry-session';
  sqlite.prepare(`INSERT INTO league_memberships (id,league_id,user_id,role,active)
    VALUES ('membership-retry','league-1','commissioner-1','commissioner',1)`).run();
  sqlite.prepare(`INSERT INTO sessions (id,user_id,session_token_hash,expires_at)
    VALUES ('session-retry','commissioner-1',?,'2099-01-01T00:00:00.000Z')`).run(await hashToken(token));
  sqlite.prepare(`INSERT INTO madden_discovery_reports
    (id,league_id,session_id,status,report_hash)
    VALUES ('report-retry','league-1','capture-1','passed','report-retry-hash')`).run();
  sqlite.prepare(`UPDATE companion_league_export_endpoints
    SET latest_ready_report_id='report-retry' WHERE league_id='league-1'`).run();
  sqlite.prepare(`INSERT INTO companion_import_destinations
    (id,league_id,franchise_season_id,label,status,created_by_user_id)
    VALUES ('destination-retry','league-1','season-2026','Retry import','active','commissioner-1')`).run();
  sqlite.prepare(`INSERT INTO league_snapshots
    (id,league_id,status,season_year,week_index,manifest_json,validation_status)
    VALUES ('snapshot-retry','league-1','active',2026,1,?,'ready')`).run(JSON.stringify({
      currentPeriod:{stage:'regular-season',week:1},currentPeriodProof:{status:'proven'}
    }));
  sqlite.prepare(`INSERT INTO league_active_snapshots (league_id,snapshot_id,activated_by)
    VALUES ('league-1','snapshot-retry','commissioner-1')`).run();
  sqlite.prepare(`INSERT INTO companion_candidate_import_runs
    (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,current_phase,
      candidate_snapshot_id,active_snapshot_id_after,created_by_user_id)
    VALUES ('candidate-retry','league-1','destination-retry','capture-1',?,'preview-ready',
      'preview-ready','snapshot-retry','snapshot-retry','commissioner-1')`).run('a'.repeat(64));
  sqlite.prepare(`INSERT INTO discord_league_installations
    (id,league_id,discord_guild_id,schedule_channel_id,status)
    VALUES ('discord-retry','league-1','123456789012345678','223456789012345678','active')`).run();
  const calls=[],binding=d1(sqlite);
  const workflow={ok:true,id:'workflow-retry',reusedExisting:true,
    status:{status:'complete',output:{run:{id:'candidate-retry'},candidateSnapshotId:'snapshot-retry'}}};
  const context={params:{leagueSlug:'fgc'},env:{DB:binding,FRANCHISE_HQ_DB:binding,
    FRANCHISE_IMPORT_WORKER:{fetch:async(url,options)=>{
      calls.push({url,body:JSON.parse(options.body)});
      if(url.endsWith('/start')&&!url.endsWith('/schedule/start'))return Response.json(workflow);
      return Response.json({ok:true,id:'schedule-retry',status:{status:'queued'}});
    }}}};
  const invoke=()=>startImportJob({...context,
    request:new Request('https://franchisehq.app/api/leagues/fgc/companion/import-job',{
      method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},
      body:JSON.stringify({sourceFingerprint:'a'.repeat(64)})
    })});
  return{sqlite,calls,workflow,invoke,context,token};
}

test('reusing a completed live import retries durable Discord delivery without rebuilding the snapshot',async()=>{
  const fixture=await completedImportRetryFixture();
  try{
    for(let attempt=0;attempt<2;attempt++){
      const response=await fixture.invoke(),payload=await response.json();
      assert.equal(response.status,200);
      assert.equal(payload.id,'workflow-retry');
      assert.equal(payload.reusedExisting,true);
      assert.equal(payload.discordScheduleSync.scheduled,true);
      assert.equal(payload.discordScheduleSync.workflowId,'schedule-retry');
    }
    const schedules=fixture.calls.filter(call=>call.url.endsWith('/schedule/start'));
    assert.equal(schedules.length,2);
    assert.equal(schedules[0].body.snapshotId,'snapshot-retry');
    assert.equal(schedules[0].body.source,'candidate-import');
    assert.equal(schedules[0].body.workflowKey,schedules[1].body.workflowKey);
    assert.equal(fixture.sqlite.prepare('SELECT COUNT(*) count FROM league_snapshots').get().count,1);
    assert.equal(fixture.sqlite.prepare('SELECT COUNT(*) count FROM companion_candidate_import_runs').get().count,1);
    assert.equal(fixture.sqlite.prepare('SELECT snapshot_id FROM league_active_snapshots').get().snapshot_id,'snapshot-retry');
  }finally{fixture.sqlite.close();}
});

test('completed import retries Discord after an identical export is deduplicated across collection sessions',async()=>{
  const fixture=await completedImportRetryFixture();
  try{
    const {sqlite}=fixture;
    sqlite.prepare(`INSERT INTO madden_discovery_sessions
      (id,league_id,token_hash,status,expires_at)
      VALUES ('capture-reexport','league-1','reexport-hash','passed','2099-01-01T00:00:00.000Z')`).run();
    sqlite.prepare(`INSERT INTO madden_discovery_reports (id,league_id,session_id,status,report_hash)
      VALUES ('report-reexport','league-1','capture-reexport','passed','report-retry-hash')`).run();
    sqlite.prepare(`UPDATE companion_league_export_endpoints
      SET latest_ready_report_id='report-reexport' WHERE league_id='league-1'`).run();
    assert.equal((await fixture.invoke()).status,200);
    assert.equal(fixture.calls.filter(call=>call.url.endsWith('/schedule/start')).length,0,
      'matching summaries with no retained capture evidence cannot establish equivalence');
    for(const route of ['league','rosters']){
      sqlite.prepare(`INSERT INTO companion_route_captures
        (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key)
        VALUES (?,'league-1','capture-1',?,'POST',100,?,?)`)
        .run(`retained-${route}`,`xbsx/742482/${route}`,`hash-${route}`,`object-${route}`);
      for(const session of ['capture-1','capture-reexport'])sqlite.prepare(`INSERT INTO madden_discovery_session_captures
        (league_id,session_id,capture_id,route_path) VALUES ('league-1',?,?,?)`)
        .run(session,`retained-${route}`,`xbsx/742482/${route}`);
    }
    for(const legacy of [false,true]){
      if(legacy)sqlite.prepare(`DELETE FROM madden_discovery_session_captures WHERE session_id='capture-1'`).run();
      const response=await fixture.invoke(),payload=await response.json();
      assert.equal(response.status,200);
      assert.equal(payload.discordScheduleSync.scheduled,true);
    }
    const schedules=fixture.calls.filter(call=>call.url.endsWith('/schedule/start'));
    assert.equal(schedules.length,2);
    assert.equal(schedules[0].body.snapshotId,'snapshot-retry');
    assert.equal(schedules[0].body.workflowKey,schedules[1].body.workflowKey);
    assert.equal(sqlite.prepare('SELECT COUNT(*) count FROM companion_candidate_import_runs').get().count,1);
    assert.equal(sqlite.prepare('SELECT snapshot_id FROM league_active_snapshots').get().snapshot_id,'snapshot-retry');
    sqlite.prepare(`INSERT INTO companion_route_captures
      (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,r2_object_key)
      VALUES ('changed-rosters','league-1','capture-reexport','xbsx/742482/rosters','POST',100,'changed-hash','changed-object')`).run();
    sqlite.prepare(`UPDATE madden_discovery_session_captures SET capture_id='changed-rosters'
      WHERE session_id='capture-reexport' AND capture_id='retained-rosters'`).run();
    assert.equal((await fixture.invoke()).status,200);
    assert.equal(fixture.calls.filter(call=>call.url.endsWith('/schedule/start')).length,2,
      'equal report summaries cannot hide changed roster payloads');
  }finally{fixture.sqlite.close();}
});

test('completed import delivery recovery requires the exact active published candidate and current source',async()=>{
  const fixture=await completedImportRetryFixture();
  try{
    fixture.workflow.status.status='running';
    assert.equal((await fixture.invoke()).status,200);
    fixture.workflow.status.status='complete';
    fixture.workflow.status.output.run.id='unrelated-candidate';
    assert.equal((await fixture.invoke()).status,200);
    fixture.workflow.status.output.run.id='candidate-retry';
    fixture.sqlite.prepare(`UPDATE companion_candidate_import_runs SET active_snapshot_id_after=NULL
      WHERE id='candidate-retry'`).run();
    assert.equal((await fixture.invoke()).status,200);
    fixture.sqlite.prepare(`UPDATE companion_candidate_import_runs SET active_snapshot_id_after='snapshot-retry'
      WHERE id='candidate-retry'`).run();
    fixture.sqlite.prepare(`INSERT INTO madden_discovery_sessions
      (id,league_id,token_hash,status,expires_at)
      VALUES ('capture-new','league-1','capture-new-hash','passed','2099-01-01T00:00:00.000Z')`).run();
    fixture.sqlite.prepare(`INSERT INTO madden_discovery_reports (id,league_id,session_id,status,report_hash)
      VALUES ('report-new','league-1','capture-new','passed','report-new-hash')`).run();
    fixture.sqlite.prepare(`UPDATE companion_league_export_endpoints
      SET latest_ready_report_id='report-new' WHERE league_id='league-1'`).run();
    assert.equal((await fixture.invoke()).status,200);
    fixture.sqlite.prepare(`UPDATE companion_league_export_endpoints
      SET latest_ready_report_id='report-retry' WHERE league_id='league-1'`).run();
    fixture.sqlite.prepare(`INSERT INTO league_snapshots (id,league_id,status,season_year,week_index,manifest_json)
      VALUES ('snapshot-new','league-1','active',2026,2,'{}')`).run();
    fixture.sqlite.prepare(`UPDATE league_active_snapshots SET snapshot_id='snapshot-new'
      WHERE league_id='league-1'`).run();
    assert.equal((await fixture.invoke()).status,200);
    assert.equal(fixture.calls.filter(call=>call.url.endsWith('/schedule/start')).length,0);
  }finally{fixture.sqlite.close();}
});

test('missing permanent endpoint never makes a private EA report the import source',async()=>{
  const sqlite=await database();
  try {
    const token='endpoint-absent-import-session';
    sqlite.prepare(`INSERT INTO league_memberships (id,league_id,user_id,role,active)
      VALUES ('membership-no-endpoint','league-1','commissioner-1','commissioner',1)`).run();
    sqlite.prepare(`INSERT INTO sessions (id,user_id,session_token_hash,expires_at)
      VALUES ('session-no-endpoint','commissioner-1',?,'2099-01-01T00:00:00.000Z')`).run(await hashToken(token));
    sqlite.prepare(`DELETE FROM companion_league_export_endpoints WHERE league_id='league-1'`).run();
    for(const mode of ['preview','weekly','yearly']) {
      const sessionId=`ea_${mode}_private`;
      sqlite.prepare(`INSERT INTO madden_discovery_sessions (id,league_id,token_hash,status,expires_at)
        VALUES (?,'league-1',?,'passed','2099-01-01T00:00:00.000Z')`).run(sessionId,`private-${mode}-hash`);
      sqlite.prepare(`INSERT INTO madden_discovery_reports
        (id,league_id,session_id,status,report_hash,generated_at)
        VALUES (?,'league-1',?,'passed',?,'2090-01-01T00:00:00.000Z')`).run(`report-${mode}`,sessionId,`private-${mode}-report-hash`);
    }
    const binding=d1(sqlite);
    const context=()=>({request:new Request('https://franchisehq.app/api/leagues/fgc/companion/candidate-import',{
      headers:{cookie:`franchise_hq_session=${token}`}
    }),params:{leagueSlug:'fgc'},env:{DB:binding,FRANCHISE_HQ_DB:binding}});
    const privateOnly=await getCandidateImport(context());
    assert.equal(privateOnly.status,200);
    assert.equal((await privateOnly.json()).source,null);
    sqlite.prepare(`INSERT INTO madden_discovery_reports
      (id,league_id,session_id,status,report_hash,generated_at)
      VALUES ('legacy-companion-report','league-1','capture-1','passed','legacy-companion-hash','2080-01-01T00:00:00.000Z')`).run();
    const legacy=await getCandidateImport(context());
    assert.equal(legacy.status,200);
    assert.equal((await legacy.json()).source.reportId,'legacy-companion-report');
    assert.equal(sqlite.prepare('SELECT COUNT(*) count FROM companion_candidate_import_runs').get().count,0);
  } finally {sqlite.close();}
});

test('commissioner start accepts a fully covered older week only as an exact same-season backfill', async () => {
  const sqlite=await database();
  try{
    sqlite.prepare(`INSERT INTO league_memberships
      (id,league_id,user_id,role,active) VALUES (?,?,?,?,1)`)
      .run('membership-backfill','league-1','commissioner-1','commissioner');
    const token='historical-backfill-session';
    sqlite.prepare(`INSERT INTO sessions
      (id,user_id,session_token_hash,expires_at) VALUES (?,?,?,?)`)
      .run('session-backfill','commissioner-1',await hashToken(token),'2099-01-01T00:00:00.000Z');
    sqlite.prepare(`INSERT INTO madden_discovery_sessions
      (id,league_id,token_hash,status,expires_at,opened_by_user_id)
      VALUES (?,?,?,?,?,?)`).run(
        'capture-active','league-1','active-token-hash','passed','2099-01-01T00:00:00.000Z','commissioner-1'
      );
    sqlite.prepare(`INSERT INTO league_game_years
      (id,league_id,game_release,edition_year,display_name,status) VALUES (?,?,?,?,?,'active')`)
      .run('game-year-backfill','league-1','Madden NFL 27',27,'Madden NFL 27');
    sqlite.prepare(`INSERT INTO game_year_franchise_seasons
      (game_year_id,league_id,franchise_season_id) VALUES (?,?,?)`)
      .run('game-year-backfill','league-1','season-2026');
    sqlite.prepare(`INSERT INTO companion_import_destinations
      (id,league_id,franchise_season_id,label,status,created_by_user_id,game_year_id)
      VALUES (?,?,?,?,?,?,?)`).run(
        'destination-backfill','league-1','season-2026','Madden 27 live imports','active','commissioner-1','game-year-backfill'
      );
    sqlite.prepare(`INSERT INTO league_snapshots
      (id,league_id,status,season_year,week_index,team_count,player_count,game_count,statistic_count,
       standing_count,warnings_json,manifest_json,validation_status,validation_error_count)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'snapshot-live-week-9','league-1','active',2026,9,32,2043,29,717,32,'[]','{}','ready',0
      );
    sqlite.prepare(`INSERT INTO game_year_snapshots
      (game_year_id,league_id,snapshot_id,snapshot_status) VALUES (?,?,?,'active')`)
      .run('game-year-backfill','league-1','snapshot-live-week-9');
    sqlite.prepare(`INSERT INTO league_active_snapshots
      (league_id,snapshot_id,activated_by) VALUES (?,?,?)`)
      .run('league-1','snapshot-live-week-9','commissioner-1');
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs
      (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,
       candidate_snapshot_id,active_snapshot_id_after,created_by_user_id)
      VALUES (?,?,?,?,?,'preview-ready',?,?,?)`).run(
        'candidate-live-week-9','league-1','destination-backfill','capture-active','active-week-9-fingerprint',
        'snapshot-live-week-9','snapshot-live-week-9','commissioner-1'
      );
    sqlite.prepare(`INSERT INTO madden_discovery_reports
      (id,league_id,session_id,status,route_count,capture_count,total_bytes,source_markers_json,
       source_verification_json,dataset_inventory_json,field_inventory_json,relationship_inventory_json,
       requirement_results_json,free_agent_evidence_json,sanitized_fixture_json,report_hash,generated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'report-backfill-week-8','league-1','capture-1','passed',43,43,1000,
        '{"week":{"expected":"8","observed":["8"]}}','{}',
        '[{"datasetType":"schedule","routePath":"xbsx/742482/week/reg/8/schedules"},{"datasetType":"statistics","routePath":"xbsx/742482/week/reg/8/passing"}]',
        '{}','{}','{"teams":{"recordCount":32},"players":{"recordCount":2043}}',
        '{"status":"blocked","recordCount":null}','{}','week-8-backfill-hash','2090-01-01T00:00:00.000Z'
      );
    sqlite.prepare(`UPDATE companion_league_export_endpoints SET
      latest_session_id='capture-1',latest_report_id='report-backfill-week-8',
      latest_ready_report_id='report-backfill-week-8' WHERE league_id='league-1'`).run();
    const captureInsert=sqlite.prepare(`INSERT INTO companion_route_captures
      (id,league_id,discovery_session_id,route_path,request_method,byte_length,payload_hash,
       r2_object_key,collections_json,received_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    for(const [id,routePath,count] of [
      ['pre-1-schedule','xbsx/742482/week/pre/1/schedules',2],
      ['pre-1-passing','xbsx/742482/week/pre/1/passing',5],
      ['pre-4-schedule','xbsx/742482/week/pre/4/schedules',0],
      ['pre-4-passing','xbsx/742482/week/pre/4/passing',0],
      ['reg-8-schedule','xbsx/742482/week/reg/8/schedules',14],
      ['reg-8-passing','xbsx/742482/week/reg/8/passing',30]
    ])captureInsert.run(id,'league-1','capture-1',routePath,'POST',100,`hash-${id}`,`captures/${id}.json`,JSON.stringify([{path:'records',count}]),'2090-01-01T00:00:00.000Z');

    const binding=d1(sqlite);
    const invoke=()=>candidateImport({
      request:new Request('https://franchisehq.app/api/leagues/fgc/companion/candidate-import',{
        method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},
        body:JSON.stringify({action:'start'})
      }),
      params:{leagueSlug:'fgc'},env:{DB:binding,FRANCHISE_HQ_DB:binding}
    });
    let response=await invoke();
    assert.equal(response.status,200);
    let payload=await response.json();
    assert.equal(payload.source.coverage.importMode,'historical-backfill');
    assert.equal(payload.run.sourceCounts.importMode,'historical-backfill');
    assert.equal(payload.run.sourceCounts.mappingRevision,CANDIDATE_MAPPING_REVISION);
    assert.deepEqual(payload.run.sourceCounts.sourcePeriods.map(period=>period.key),[
      'preseason:1','regular-season:8'
    ]);
    assert.equal(payload.run.sourceCounts.sourceCaptureIds.includes('pre-4-schedule'),false);
    assert.equal(payload.run.sourceCounts.sourceCaptureIds.includes('pre-4-passing'),false);
    assert.equal(payload.run.activeSnapshotIdBefore,'snapshot-live-week-9');
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM companion_candidate_import_runs
      WHERE id<>'candidate-live-week-9'`).get().count,1);
    const revisionRunId=payload.run.id;
    response=await invoke();
    assert.equal(response.status,200);
    payload=await response.json();
    assert.equal(payload.run.id,revisionRunId);
    assert.equal(payload.reused,true);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM companion_candidate_import_runs
      WHERE id<>'candidate-live-week-9'`).get().count,1);

    sqlite.prepare(`DELETE FROM companion_route_captures WHERE league_id='league-1'`).run();
    sqlite.prepare(`UPDATE madden_discovery_reports SET dataset_inventory_json=?,report_hash=?
      WHERE id='report-backfill-week-8'`).run(
        '[{"datasetType":"schedule","routePath":"xbsx/742482/week/reg/8/schedules"}]',
        'partial-week-8-backfill-hash'
      );
    response=await invoke();
    assert.equal(response.status,409);
    payload=await response.json();
    assert.match(payload.error,/requires both schedule and statistics/i);

    sqlite.prepare(`UPDATE madden_discovery_reports SET dataset_inventory_json=?,report_hash=?
      WHERE id='report-backfill-week-8'`).run(
        '[{"datasetType":"schedule","routePath":"xbsx/742482/week/reg/8/schedules"},{"datasetType":"statistics","routePath":"xbsx/742482/week/reg/8/passing"}]',
        'incompatible-week-8-backfill-hash'
      );
    sqlite.prepare(`INSERT INTO franchise_seasons
      (id,league_id,source_system,source_franchise_id,source_season_id,game_release,display_name,season_year,status)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
        'season-other','league-1','ea-madden-companion','742482','other','Madden NFL 27','Other season',2025,'closed'
      );
    sqlite.prepare(`INSERT INTO companion_import_destinations
      (id,league_id,franchise_season_id,label,status,created_by_user_id,game_year_id)
      VALUES (?,?,?,?,?,?,?)`).run(
        'destination-other','league-1','season-other','Other season','archived','commissioner-1','game-year-backfill'
      );
    sqlite.prepare(`UPDATE companion_candidate_import_runs SET destination_id='destination-other'
      WHERE id='candidate-live-week-9'`).run();
    response=await invoke();
    assert.equal(response.status,409);
    payload=await response.json();
    assert.match(payload.error,/exact active Madden game year and franchise season/i);
    assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length,0);
  }finally{sqlite.close()}
});

test('one finalize request atomically publishes the exact validated snapshot and is idempotent', async () => {
  const sqlite=await database();
  try{
    sqlite.prepare(`INSERT INTO league_memberships
      (id,league_id,user_id,role,active) VALUES (?,?,?,?,1)`)
      .run('membership-1','league-1','commissioner-1','commissioner');
    const token='candidate-live-session';
    sqlite.prepare(`INSERT INTO sessions
      (id,user_id,session_token_hash,expires_at) VALUES (?,?,?,?)`)
      .run('session-1','commissioner-1',await hashToken(token),'2099-01-01T00:00:00.000Z');
    sqlite.prepare(`INSERT INTO league_game_years
      (id,league_id,game_release,edition_year,display_name,status) VALUES (?,?,?,?,?,'active')`)
      .run('game-year-27','league-1','Madden NFL 27',27,'Madden NFL 27');
    sqlite.prepare(`INSERT INTO game_year_franchise_seasons
      (game_year_id,league_id,franchise_season_id) VALUES (?,?,?)`)
      .run('game-year-27','league-1','season-2026');
    sqlite.prepare(`INSERT INTO companion_import_destinations
      (id,league_id,franchise_season_id,label,status,created_by_user_id,game_year_id)
      VALUES (?,?,?,?,?,?,?)`)
      .run('destination-live','league-1','season-2026','Madden 27 live imports','active','commissioner-1','game-year-27');
    sqlite.prepare(`INSERT INTO madden_discovery_reports
      (id,league_id,session_id,status,route_count,capture_count,total_bytes,source_markers_json,
       source_verification_json,dataset_inventory_json,field_inventory_json,relationship_inventory_json,
       requirement_results_json,free_agent_evidence_json,sanitized_fixture_json,report_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'report-week-9','league-1','capture-1','passed',43,43,1000,'{"week":{"expected":"9","observed":["9"]}}',
        '{}','[]','{}','{}','{"teams":{"recordCount":32},"players":{"recordCount":2043}}',
        '{"status":"blocked","recordCount":null}','{}','week-9-report-hash'
      );
    const snapshot=sqlite.prepare(`INSERT INTO league_snapshots
      (id,league_id,status,season_year,week_index,team_count,player_count,game_count,statistic_count,
       standing_count,warnings_json,manifest_json,validation_status,validation_error_count)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    snapshot.run('snapshot-week-7','league-1','active',2026,7,32,2044,14,510,32,'[]','{}','ready',0);
    snapshot.run('snapshot-week-9','league-1','validated',2026,9,32,2043,20,900,32,'["Week 8 missing"]','{}','ready',0);
    sqlite.prepare(`INSERT INTO league_active_snapshots
      (league_id,snapshot_id,activated_by) VALUES (?,?,?)`).run('league-1','snapshot-week-7','commissioner-1');
    const gameYearSnapshot=sqlite.prepare(`INSERT INTO game_year_snapshots
      (game_year_id,league_id,snapshot_id,snapshot_status) VALUES (?,?,?,?)`);
    gameYearSnapshot.run('game-year-27','league-1','snapshot-week-7','active');
    gameYearSnapshot.run('game-year-27','league-1','snapshot-week-9','candidate');
    sqlite.prepare(`INSERT INTO companion_candidate_import_runs
      (id,league_id,destination_id,discovery_session_id,source_fingerprint,status,completeness_status,
       current_phase,phase_index,result_counts_json,warnings_json,candidate_snapshot_id,
       active_snapshot_id_before,created_by_user_id)
      VALUES (?,?,?,?,?,'preview-ready','rostered-players-only','preview-ready',8,?,?,?,?,?)`).run(
        'candidate-week-9','league-1','destination-live','capture-1','week-9-fingerprint','{}',
        '["Week coverage gap after active Week 7: missing Week 8."]','snapshot-week-9','snapshot-week-7','commissioner-1'
      );
    sqlite.prepare(`INSERT INTO discord_league_installations (id,league_id,discord_guild_id,schedule_channel_id,status)
      VALUES ('discord-installation','league-1','123456789012345678','223456789012345678','active')`).run();
    let schedulingAttempts=0;
    const binding=d1(sqlite);
    const invoke=()=>candidateImport({
      request:new Request('https://franchisehq.app/api/leagues/fgc/companion/candidate-import',{
        method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},
        body:JSON.stringify({action:'finalize',runId:'candidate-week-9',durationMs:45000,clientTimings:{sourceEligibilityMs:1200}})
      }),
      params:{leagueSlug:'fgc'},env:{DB:binding,FRANCHISE_HQ_DB:binding,
        FRANCHISE_IMPORT_WORKER:{fetch:async()=>{schedulingAttempts++;throw new Error('Schedule service unavailable');}}}
    });
    let response=await invoke();
    assert.equal(response.status,200);
    let payload=await response.json();
    assert.equal(payload.run.activationPerformed,true);
    assert.equal(schedulingAttempts,1);
    assert.equal(payload.discordScheduleSync.scheduled,false);
    assert.equal(payload.discordScheduleSync.reason,'durable-schedule-start-failed');
    assert.equal(payload.run.activeSnapshotChanged,true);
    assert.equal(payload.run.phaseState['source-eligibility'].durationMs,1200);
    assert.equal(payload.run.phaseState['atomic-activation'].status,'complete');
    assert.equal(Number.isFinite(payload.importPerformance.activationMs),true);
    assert.equal(sqlite.prepare(`SELECT snapshot_id FROM league_active_snapshots WHERE league_id='league-1'`).get().snapshot_id,'snapshot-week-9');
    assert.deepEqual(sqlite.prepare(`SELECT id,status FROM league_snapshots ORDER BY id`).all().map(row=>({...row})),[
      {id:'snapshot-week-7',status:'archived'},
      {id:'snapshot-week-9',status:'active'}
    ]);
    const counts=JSON.parse(sqlite.prepare(`SELECT result_counts_json FROM companion_candidate_import_runs WHERE id='candidate-week-9'`).get().result_counts_json);
    assert.equal(counts.freeAgentStatus,'blocked');
    assert.equal(counts.freeAgentCount,null);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM tenant_audit_events WHERE action='companion.live_import.activate'`).get().count,1);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM league_snapshot_lifecycle_events WHERE event_type='import-activated'`).get().count,1);
    response=await candidateImport({
      request:new Request('https://franchisehq.app/api/leagues/fgc/companion/candidate-import',{
        method:'POST',headers:{'content-type':'application/json',cookie:`franchise_hq_session=${token}`},
        body:JSON.stringify({action:'record-performance',runId:'candidate-week-9',clickToLiveMs:48750,browserRefreshMs:215,browserRefreshOk:true})
      }),
      params:{leagueSlug:'fgc'},env:{DB:binding,FRANCHISE_HQ_DB:binding}
    });
    assert.equal(response.status,200);
    payload=await response.json();
    assert.equal(payload.run.durationMs,48750);
    assert.equal(payload.run.phaseState['browser-refresh'].durationMs,215);
    assert.equal(payload.run.phaseState['browser-refresh'].status,'complete');
    response=await invoke();
    assert.equal(response.status,200);
    payload=await response.json();
    assert.equal(payload.run.activationPerformed,true);
    assert.equal(sqlite.prepare(`SELECT COUNT(*) count FROM tenant_audit_events WHERE action='companion.live_import.activate'`).get().count,1);
    assert.equal(sqlite.prepare('PRAGMA foreign_key_check').all().length,0);
  }finally{sqlite.close()}
});

test('commissioner live import activates only its validated candidate and never resets, prunes, or reinterprets Free Agents', async () => {
  const [candidate,builder,lifecycle,ui,worker,job,report,reportHelper,classifier,schedule,statistics,app]=await Promise.all([
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/candidate-import.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/build-snapshot.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/snapshot-lifecycle.js',import.meta.url),'utf8'),
    readFile(new URL('../../league-engine/one-click-import.js',import.meta.url),'utf8'),
    readFile(new URL('../../workers/franchise-import-worker/src/index.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/import-job.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/discovery-report.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/_lib/madden-discovery-report.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/classify.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/map-schedule.js',import.meta.url),'utf8'),
    readFile(new URL('../../functions/api/leagues/[leagueSlug]/companion/map-statistics.js',import.meta.url),'utf8'),
    readFile(new URL('../../app.js',import.meta.url),'utf8')
  ]);
  assert.match(candidate,/requireCommissioner\(context\)/);
  assert.doesNotMatch(candidate,/requirePlatformOwner/);
  assert.match(candidate,/freeAgentCount:\['located','empty-confirmed'\]/);
  assert.match(candidate,/captureDigest/);
  assert.match(candidate,/CANDIDATE_MAPPING_REVISION/);
  assert.match(candidate,/retainedPeriodBundle/);
  assert.match(candidate,/sourceCaptureIds/);
  assert.match(candidate,/payload_hash/);
  assert.match(candidate,/runForSource/);
  assert.match(candidate,/destination_id=\? AND source_fingerprint=\?/);
  assert.match(candidate,/selectionStatus:run \? 'existing-source' : 'new-source'/);
  assert.match(candidate,/reportForSession/);
  assert.match(candidate,/active snapshot changed during candidate import/i);
  assert.match(candidate,/INSERT INTO league_active_snapshots/);
  assert.match(candidate,/COALESCE\(\(SELECT snapshot_id FROM league_active_snapshots WHERE league_id=\?\),''\)=\?/);
  assert.match(candidate,/companion\.live_import\.activate/);
  assert.match(candidate,/freeAgentInterpretedAsZero:false/);
  assert.doesNotMatch(candidate,/DELETE\s+FROM/i);

  assert.match(builder,/mode:'non-destructive'/);
  assert.match(builder,/candidateImportRunId/);
  assert.match(builder,/exact analyzed discovery session/);
  assert.match(builder,/madden_discovery_session_captures/);
  assert.match(builder,/historyCarryForward/);
  assert.match(builder,/candidateHistoricalBackfill/);
  assert.match(builder,/Historical Week/);
  assert.match(builder,/checkpointed-domain-v3/);
  assert.match(builder,/regular-and-playoff-only-v3/);
  assert.match(builder,/const BUILD_RECORD_LIMIT=500/);
  assert.match(builder,/const BUILD_WRITE_BYTES=500000/);
  assert.match(builder,/FROM json_each\(\?\)/);
  assert.match(builder,/extendTeamIdRebaseFromMatchingGames/);
  assert.match(builder,/domain==='teams'/);
  assert.match(builder,/domain==='players'/);
  assert.match(builder,/domain==='standings'/);
  assert.match(builder,/candidate_snapshot_id=\?/);
  assert.match(builder,/ON CONFLICT\(snapshot_id,domain,external_id\) DO UPDATE/);
  assert.match(builder,/checkpointToken/);
  assert.match(builder,/candidateCoverageWarnings/);
  assert.match(builder,/domain IN \('games','statistics'\)/);
  assert.doesNotMatch(builder,/DELETE\s+FROM/i);
  assert.doesNotMatch(builder,/(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+|FROM\s+)?league_active_snapshots/i);

  assert.match(schedule,/resolveMaddenPeriod\(capture\.route_path,collection\.objects\)/);
  assert.match(schedule,/period\?\.playable\?period\.week:meta\.week\?\?/);
  assert.match(schedule,/candidateImportRunId/);
  assert.match(statistics,/forceProcessRetainedBundle/);
  assert.match(statistics,/Math\.min\(4,Number\(body\.batches\)\|\|1\)/);
  for(const source of [ui,worker])assert.match(source,/candidateImportRunId/);
  for(const source of [ui,worker])assert.match(source,/action:'next',runId,batches:4/);
  assert.match(ui,/action:'next',candidateImportRunId,snapshotId,limit:500/);
  assert.match(worker,/checkpointedPhase\(context,step,'build-candidate'/);
  assert.match(worker,/action:'next',candidateImportRunId:context\.runId,snapshotId,limit:4000/);
  assert.match(ui,/stopped making progress at its durable checkpoint/);
  for(const source of [ui,worker])assert.match(source,/checkpointToken/);
  assert.match(ui,/action:'validate-next',snapshotId,limit:500,batches:4/);
  assert.match(ui,/action:'record-performance'/);
  assert.match(ui,/Click to live/);
  assert.match(ui,/Thread readiness/);

  assert.match(lifecycle,/\['activate','rollback'\]\.includes\(action\)/);
  assert.match(lifecycle,/requirePlatformOwner\(context\)/);
  for(const source of [ui,worker]){
    assert.doesNotMatch(source,/action\s*:\s*['"]activate['"]/);
    assert.doesNotMatch(source,/activate-snapshot|verify-active-snapshot/);
    assert.doesNotMatch(source,/storage-preflight|data-reset|demo fallback|local fallback/i);
    assert.match(source,/candidate-import/);
    assert.match(source,/activationPerformed:true/);
  }
  assert.doesNotMatch(ui,/Create Private Destination/);
  assert.match(ui,/Import Latest Export/);
  assert.match(ui,/Madden Companion Import/);
  assert.match(ui,/data-copy-permanent-export-url/);
  assert.match(ui,/data-refresh-companion-import/);
  assert.match(ui,/Latest Snapshot/);
  assert.match(ui,/renderSecurityControls/);
  assert.match(ui,/CURRENT STEP/);
  assert.match(ui,/Atomic safety/);
  assert.match(ui,/Import Latest Export/);
  assert.match(ui,/Latest Export Live/);
  assert.match(ui,/Make Import Live/);
  assert.match(ui,/Active \/ captured week/);
  assert.match(ui,/under 60 seconds/);
  assert.match(ui,/function failureGuidance/);
  assert.match(ui,/What to do:/);
  assert.match(ui,/Support code:/);
  assert.match(ui,/Your current league data is still live/);
  assert.match(ui,/renderImportNotification/);
  assert.match(ui,/data-franchise-import-notification/);
  assert.match(ui,/actionable-failure-guidance/);
  assert.doesNotMatch(ui,/Free Agent count is unknown, never zero/);
  assert.match(ui,/discoverySessionId/);
  assert.match(ui,/liveData\?\.refresh/);
  assert.match(ui,/franchisehq:one-click-import-complete/);
  assert.match(ui,/Historical backfill/);
  assert.doesNotMatch(ui,/location\.reload/);
  assert.match(app,/franchisehq:one-click-import-complete/);
  assert.match(app,/syncTradeCenterLiveBridge\(\{rerender:false,forceLive:true\}\)/);
  assert.match(app,/renderRoute\(route\)/);
  assert.match(job,/60\*60\*1000/);
  assert.doesNotMatch(job,/x-franchisehq-platform-owner-account-id/);

  // Production cold-path remediation reuses only exact immutable source-lock
  // evidence, bounds R2 concurrency, and reduces D1/HTTP round trips.
  assert.match(report,/body\.reuseExisting === true/);
  assert.match(reportHelper,/retained\.generated_at/);
  assert.match(reportHelper,/newestObservedAt/);
  assert.match(classifier,/INSPECTION_CONCURRENCY = 8/);
  assert.match(classifier,/reusedInspectionCount/);
  assert.match(classifier,/madden_discovery_session_captures/);
  assert.match(worker,/classify'\),'POST',\{discoverySessionId:context\.discoverySessionId\}/);
  assert.match(statistics,/RECORD_CHUNK_SIZE=200/);
  assert.match(statistics,/D1_LOOKUP_CHUNK_SIZE=75/);
  assert.match(statistics,/await db\.batch\(lookups\)/);
  assert.doesNotMatch(statistics,/\.slice\(0,100\)/);
  assert.match(statistics,/ROUTE_INSPECTION_CONCURRENCY=4/);
  assert.match(lifecycle,/Math\.min\(4,Number\(body\.batches\)/);
  assert.match(worker,/limit:2000,batches:4/);
  assert.match(worker,/reuseExisting:true/);
});


test('empty EA postseason bracket placeholders are omitted without hiding malformed real games',()=>{
  const placeholder={scheduleId:545784136,homeTeamId:0,awayTeamId:0,homeScore:0,awayScore:0,stageIndex:1,weekIndex:18,status:1};
  for(const weekIndex of [18,19,20,22])assert.equal(isUnassignedSchedulePlaceholder({...placeholder,weekIndex}),true);
  for(const change of [{homeTeamId:1},{awayTeamId:2},{homeScore:7},{awayScore:3},{weekIndex:0},{stageIndex:0},{status:2},{completed:true}]){
    assert.equal(isUnassignedSchedulePlaceholder({...placeholder,...change}),false,JSON.stringify(change));
  }
  const blank={externalId:'empty',sourceRecord:placeholder};
  const actual={externalId:'actual',sourceRecord:{...placeholder,homeTeamId:10,awayTeamId:20}};
  assert.deepEqual(selectAuthoritativeScheduleGames([blank,actual]),[actual]);
});


test('snapshot plans remove preseason games and statistics, including carried-forward rows, but keep rosters',async()=>{
  const {plannedRecords}=await import('../../functions/api/leagues/[leagueSlug]/companion/build-snapshot.js');
  const items=[{external_id:'pre',stage:'preseason'},{external_id:'reg',stage:'regular-season'},{external_id:'post',stage:'playoffs'}];
  for(const domain of ['games','statistics'])assert.deepEqual(plannedRecords(domain,items,r=>r.external_id).map(r=>r.externalId),['post','reg']);
  assert.equal(plannedRecords('players',items,r=>r.external_id).length,3);
});
