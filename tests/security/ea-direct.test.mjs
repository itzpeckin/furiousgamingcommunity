import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, walkFiles } from '../../tools/lib/project.mjs';
import { hashToken } from '../../functions/_lib/auth.js';
import { sealEa, openEa, parseEaRedirect, safeEaError, eaErrorResponse, readEaBody, createEaSetup, loadEaSetup, lockEaSetup, setupScope } from '../../functions/_lib/ea-direct.js';
import { createEaClient, EaClientError } from '../../functions/_lib/ea-client.js';
import { onRequest as middleware } from '../../functions/api/leagues/[leagueSlug]/ea-direct/_middleware.js';
import { onRequestGet as connectionGet, onRequestPost as connectionPost } from '../../functions/api/leagues/[leagueSlug]/ea-direct/connection.js';
import { onRequestPost as syncPost, publicEaJob } from '../../functions/api/leagues/[leagueSlug]/ea-direct/sync.js';
import { onRequestPost as stepPost } from '../../functions/api/leagues/[leagueSlug]/ea-direct/collect-step.js';

const envKey={EA_CREDENTIAL_KEY:'ab'.repeat(32),EA_CLIENT_SECRET:'test-only-ea-client-secret'};
function d1(sqlite){return{prepare(sql){let args=[];const stmt=sqlite.prepare(sql),p={bind(...v){args=v;return p;},async first(){return stmt.get(...args)||null;},async all(){return{results:stmt.all(...args)};},async run(){const r=stmt.run(...args);return{meta:{changes:Number(r.changes)}};}};return p;},async batch(statements){sqlite.exec('BEGIN');try{const result=[];for(const s of statements)result.push(await s.run());sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};}
async function fixture(){
  const sqlite=new DatabaseSync(':memory:');sqlite.exec('PRAGMA foreign_keys=ON');
  for(const file of(await walkFiles()).filter(f=>/^migrations\/\d+_.*\.sql$/.test(f)).sort())sqlite.exec(await readFile(path.join(ROOT,file),'utf8'));
  for(const id of['a','b'])sqlite.prepare(`INSERT INTO leagues(id,name,slug,public_status,tenant_status) VALUES(?,?,?,'active','enabled')`).run(id,`League ${id}`,`league-${id}`);
  sqlite.prepare(`INSERT INTO users(id,discord_user_id,discord_username,display_name) VALUES('user-a','100000000000000001','tester','Tester')`).run();
  sqlite.prepare(`INSERT INTO league_memberships(id,league_id,user_id,role,active) VALUES('member-a','a','user-a','commissioner',1)`).run();
  sqlite.prepare(`INSERT INTO sessions(id,user_id,session_token_hash,expires_at) VALUES('session-a','user-a','session-hash','2099-01-01')`).run();
  const delegated='test-only-delegated-credential';
  sqlite.prepare(`INSERT INTO server_import_delegations(token_hash,session_id,league_id,expires_at) VALUES(?,'session-a','a','2099-01-01')`).run(await hashToken(delegated));
  const db=d1(sqlite),env={...envKey,DB:db};
  const context=(slug,body,token=delegated,route='connection')=>({params:{leagueSlug:slug},env,request:new Request(`https://franchisehq.app/api/leagues/${slug}/ea-direct/${route}`,{method:body?'POST':'GET',headers:{'content-type':'application/json',...(token?{'x-franchisehq-import-token':token}:{})},...(body?{body:JSON.stringify(body)}:{})})});
  return{sqlite,db,env,context,state:{db,env,league:{id:'a'},session:{user:{id:'user-a'},sessionId:'session-a'}}};
}

test('EA credentials are authenticated ciphertext bound to exact league/record',async()=>{
  const secret={accessToken:'test-only-personal-token',refreshToken:'test-only-refresh'};
  const sealed=await sealEa(envKey,'league:a:connection:1',secret);
  assert.equal(sealed.includes(secret.accessToken),false);
  assert.deepEqual(await openEa(envKey,'league:a:connection:1',sealed),secret);
  await assert.rejects(openEa(envKey,'league:b:connection:1',sealed),/Reconnect|reconnect/);
  await assert.rejects(openEa({...envKey,EA_CREDENTIAL_KEY:'cd'.repeat(32)},'league:a:connection:1',sealed),/Reconnect|reconnect/);
  await assert.rejects(openEa(envKey,'league:a:connection:1',`${sealed.slice(0,-2)}${sealed.endsWith('00')?'01':'00'}`),/Reconnect|reconnect/);
});
test('EA callback only accepts exact loopback, code, and this setup state',()=>{
  assert.equal(parseEaRedirect('http://127.0.0.1/success?code=valid&state=ours','ours'),'valid');
  for(const value of['https://evil.test/success?code=x&state=ours','http://localhost/success?code=x&state=ours','http://127.0.0.1/success?code=x&state=other','http://127.0.0.1/success?code=x','http://127.0.0.1/success?code=x&code=y&state=ours','http://user:pass@127.0.0.1/success?code=x&state=ours'])assert.throws(()=>parseEaRedirect(value,'ours'));
});
test('EA errors and oversized requests cannot leak upstream secrets',async()=>{
  const safe=safeEaError(new Error('upstream https://example.test/secret-token'));
  assert.equal(JSON.stringify(safe).includes('secret-token'),false);
  await assert.rejects(readEaBody(new Request('https://test.invalid',{method:'POST',body:'x'.repeat(17000)})),/large/);
});

test('season recovery diagnostics reach the commissioner without exposing provider or credential fields',async()=>{
  const diagnostic={reportedYear:2028,preparedYear:2029,stage:'offseason',week:16,reason:'prepared-season-ahead',
    matchingSeasonCount:0,preparedSeasonCount:1,sourceSeasonIdPresent:false,
    rawBody:'private-provider-response',credential:'private-token',sourceSeasonId:'private-source'};
  const error=new EaClientError('EA_SEASON_MISMATCH','The next season is prepared.',{status:409});
  error.seasonDiagnostic=diagnostic;
  const body=await eaErrorResponse(error).json();
  const job=publicEaJob({error_code:'EA_SEASON_MISMATCH',status:'failed',result_json:JSON.stringify({seasonDiagnostic:diagnostic})});
  assert.deepEqual(job.seasonDiagnostic,body.seasonDiagnostic);
  assert.equal(job.seasonDiagnostic.reportedYear,2028);assert.equal(job.seasonDiagnostic.preparedYear,2029);
  assert.equal(job.seasonDiagnostic.week,16);assert.equal(job.seasonDiagnostic.reason,'prepared-season-ahead');
  assert.doesNotMatch(JSON.stringify(body)+JSON.stringify(job),/private-|rawBody|credential/);
  const malformed=publicEaJob({error_code:'EA_SEASON_MISMATCH',result_json:JSON.stringify({seasonDiagnostic:{
    reportedYear:'private-year',preparedYear:-1,stage:'private-stage',week:99,reason:'private-reason',matchingSeasonCount:999}})});
  for(const key of ['reportedYear','preparedYear','stage','week','reason','matchingSeasonCount'])assert.equal(malformed.seasonDiagnostic[key],null);
  assert.equal(publicEaJob({error_code:null,result_json:JSON.stringify({seasonDiagnostic:diagnostic})}).seasonDiagnostic,undefined);
});

test('EA failure responses and support logs expose only reconstructed diagnostics',async()=>{
  const logs=[],originalWarn=console.warn;
  const client=createEaClient(envKey,{fetchImpl:async()=>Response.json({error:'invalid_grant',error_description:'private-access private-refresh private-code https://private.invalid'},{status:400})});
  console.warn=value=>logs.push(value);
  try{
    let failure;
    try{await client.exchangeCode('private-code');}catch(error){failure=error;}
    failure.diagnostic.rawBody='private-access';
    const response=eaErrorResponse(failure),body=await response.json();
    assert.equal(response.status,409);
    assert.match(body.message,/Failed step: EA sign-in token \(EA HTTP 400\); INVALID_GRANT/);
    assert.equal(body.diagnostic.step,'account-token');
    assert.ok(body.referenceId);
    assert.equal(logs.length,1);
    assert.equal(JSON.parse(logs[0]).referenceId,body.referenceId);
    assert.deepEqual(Object.keys(JSON.parse(logs[0])).sort(),['event','httpStatus','providerCode','referenceId','step','stepLabel']);
    assert.doesNotMatch(JSON.stringify(body)+logs.join(''),/private-access|private-refresh|private-code|private\.invalid|rawBody/);
    const unknown=await eaErrorResponse(Object.assign(new Error('private-access'),{name:'EaClientError',diagnostic:{step:'account-token'}})).json();
    assert.equal(unknown.diagnostic,undefined);
    assert.equal(logs.length,1);
    assert.doesNotMatch(JSON.stringify(unknown),/private-access/);
  }finally{console.warn=originalWarn;}
});
test('legacy EA probes stay closed while only reviewed routes continue',async()=>{
  for(const suffix of['oauth','discovery','probe','connection/extra']){const r=await middleware({request:new Request(`https://franchisehq.app/api/leagues/a/ea-direct/${suffix}`),next(){throw new Error('Legacy route reached');}});assert.equal(r.status,404);}
  assert.equal(await middleware({request:new Request('https://franchisehq.app/api/leagues/a/ea-direct/connection'),next:()=>42}),42);
});
test('EA setup is tenant, commissioner, session scoped and no token reaches browser',async()=>{
  const f=await fixture();try{
    assert.equal((await connectionGet(f.context('league-a',null,null))).status,401);
    assert.equal((await connectionGet(f.context('league-b'))).status,404);
    const response=await connectionPost(f.context('league-a',{action:'begin'}));assert.equal(response.status,200);
    const body=await response.json();assert.match(body.loginUrl,/accounts\.ea\.com/);assert.ok(body.setup.id);
    assert.equal(JSON.stringify(body).includes('test-only-ea-client-secret'),false);
    assert.equal(JSON.stringify(body).includes('credential_cipher'),false);
    const setup=await loadEaSetup(f.state,body.setup.id);
    await assert.rejects(loadEaSetup({...f.state,league:{id:'b'}},setup.id),/expired/);
    await assert.rejects(loadEaSetup({...f.state,session:{...f.state.session,sessionId:'other'}},setup.id),/expired/);
    await lockEaSetup(f.db,setup);await assert.rejects(lockEaSetup(f.db,setup),/already running/);
    f.sqlite.prepare(`UPDATE ea_direct_setups SET expires_at='2000-01-01' WHERE id=?`).run(setup.id);
    await assert.rejects(loadEaSetup(f.state,setup.id),/expired/);
  }finally{f.sqlite.close();}
});

test('failed profile connection returns Madden step diagnostics and releases the setup lock without importing',async()=>{
  const f=await fixture(),originalFetch=globalThis.fetch,originalWarn=console.warn;
  try{
    const setup=await createEaSetup(f.state);
    const payload={token:{accessToken:'private-account',refreshToken:'private-refresh',expiresAt:'2099-01-01'},personas:[{id:'123',platform:'ps5',namespace:'ps3',entitlement:'MADDEN_27PS5',name:'Coach'}]};
    f.sqlite.prepare(`UPDATE ea_direct_setups SET stage='persona',payload_cipher=? WHERE id=?`).run(await sealEa(f.env,setupScope(setup),payload),setup.id);
    const responses=[new Response(null,{status:302,headers:{location:'http://127.0.0.1/success?code=private-code'}}),Response.json({access_token:'private-profile',refresh_token:'private-refresh',expires_in:3600}),Response.json({error:'invalid_token',error_description:'private-profile private-account'},{status:401})];
    globalThis.fetch=async()=>{assert.ok(responses.length);return responses.shift();};
    console.warn=()=>{};
    const response=await connectionPost(f.context('league-a',{action:'select-persona',setupId:setup.id,personaId:'ps5:123'}));
    const body=await response.json();
    assert.equal(response.status,409);
    assert.equal(body.diagnostic.step,'madden-login');
    assert.equal(body.diagnostic.httpStatus,401);
    assert.match(body.message,/Madden service sign-in/);
    assert.doesNotMatch(JSON.stringify(body),/private-profile|private-account|private-refresh|private-code/);
    assert.equal(responses.length,0);
    const retained=await loadEaSetup(f.state,setup.id);
    assert.equal(retained.stage,'persona');assert.equal(retained.lock_until,null);
    const status=await (await connectionGet(f.context('league-a'))).json();
    assert.equal(status.setup.personas[0].id,'ps5:123');
    for(const table of ['ea_direct_connections','ea_direct_collection_jobs','league_snapshots'])assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
  }finally{globalThis.fetch=originalFetch;console.warn=originalWarn;f.sqlite.close();}
});
test('beginning EA setup supersedes only that user/session and disconnect does not touch snapshots',async()=>{
  const f=await fixture();try{
    const first=await createEaSetup(f.state),second=await createEaSetup(f.state);
    assert.notEqual(first.id,second.id);await assert.rejects(loadEaSetup(f.state,first.id));
    const before=f.sqlite.prepare(`SELECT * FROM companion_league_export_endpoints ORDER BY league_id`).all();
    assert.equal((await connectionPost(f.context('league-a',{action:'disconnect'}))).status,200);
    assert.deepEqual(f.sqlite.prepare(`SELECT * FROM companion_league_export_endpoints ORDER BY league_id`).all(),before);
    assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM league_snapshots`).get().n,0);
  }finally{f.sqlite.close();}
});
test('collection cannot start without configuration/connection and internal steps reject browser sessions',async()=>{
  const f=await fixture();try{
    assert.equal((await syncPost(f.context('league-b',{mode:'preview'}))).status,404);
    const result=await syncPost(f.context('league-a',{mode:'preview'}));assert.equal(result.status,409);
    assert.equal((await stepPost(f.context('league-a',{id:'unknown'},undefined,'collect-step'))).status,404);
    assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM ea_direct_collection_jobs`).get().n,0);
  }finally{f.sqlite.close();}
});

test('reconnect cancels the old EA collection before starting fresh sign-in without changing league data',async()=>{
  const f=await fixture();try{
    await franchiseSetup(f);
    f.sqlite.exec("INSERT INTO ea_direct_collection_jobs(id,league_id,connection_id,actor_id,session_id,mode,status,token_hash,expires_at,state_cipher) VALUES('stuck-job','a','old','user-a','session-a','weekly','running','test-hash','2099-01-01','old-state')");
    const before=f.sqlite.prepare('SELECT * FROM companion_league_export_endpoints ORDER BY league_id').all();
    const response=await connectionPost(f.context('league-a',{action:'begin'}));
    assert.equal(response.status,200);
    const body=await response.json();assert.equal(body.status,'signing-in');assert.ok(body.setup.id);assert.equal(body.connection,null);
    const job=f.sqlite.prepare("SELECT status,state_cipher FROM ea_direct_collection_jobs WHERE id='stuck-job'").get();
    assert.equal(job.status,'cancelled');assert.equal(job.state_cipher,null);
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM companion_league_export_endpoints ORDER BY league_id').all(),before);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM league_snapshots').get().n,0);
  }finally{f.sqlite.close();}
});

async function franchiseSetup(f){
  const setup=await createEaSetup(f.state);
  const payload={token:{accessToken:'test-only-token',refreshToken:'test-only-refresh',expiresAt:'2099-01-01'},
    persona:{id:'123',platform:'ps5',name:'EA player'},leagues:[{leagueId:321,leagueName:'Selected franchise'}]};
  f.sqlite.prepare(`UPDATE ea_direct_setups SET stage='franchise',payload_cipher=? WHERE id=?`).run(await sealEa(f.env,setupScope(setup),payload),setup.id);
  f.sqlite.prepare(`INSERT INTO ea_direct_connections(id,league_id,connected_by,status,platform,persona_id,persona_name,external_league_id,external_league_name,credential_cipher) VALUES('old','a','user-a','connected','ps5','123','EA player','321','Existing franchise','retained-cipher')`).run();
  return setup;
}
test('EA connection replacement atomically completes an authorized current setup',async()=>{
  const f=await fixture();try{
    const setup=await franchiseSetup(f);
    const response=await connectionPost(f.context('league-a',{action:'connect',setupId:setup.id,externalLeagueId:321}));
    assert.equal(response.status,200);const body=await response.json();
    assert.equal(body.connection.externalLeagueId,'321');assert.notEqual(body.connection.id,'old');
    assert.equal(f.sqlite.prepare(`SELECT stage FROM ea_direct_setups WHERE id=?`).get(setup.id).stage,'complete');
    assert.equal(f.sqlite.prepare(`SELECT credential_cipher FROM ea_direct_connections WHERE id='old'`).get().credential_cipher,null);
    assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM ea_direct_connections WHERE status='connected'`).get().n,1);
  }finally{f.sqlite.close();}
});
for(const race of ['disconnect','new-setup','logout','membership-revoked','session-expired','setup-expired','lock-expired','collection-started']){
  test(`in-flight EA connect cannot replace a connection after ${race}`,async()=>{
    const f=await fixture();try{
      const setup=await franchiseSetup(f),originalBatch=f.db.batch.bind(f.db);let raced=false;
      f.db.batch=async statements=>{
        if(!raced){
          raced=true;
          if(race==='disconnect')assert.equal((await connectionPost(f.context('league-a',{action:'disconnect'}))).status,200);
          if(race==='new-setup')await createEaSetup(f.state);
          if(race==='logout')f.sqlite.exec(`UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE id='session-a'`);
          if(race==='membership-revoked')f.sqlite.exec(`UPDATE league_memberships SET active=0 WHERE id='member-a'`);
          if(race==='session-expired')f.sqlite.exec(`UPDATE sessions SET absolute_expires_at='2000-01-01' WHERE id='session-a'`);
          if(race==='setup-expired')f.sqlite.prepare(`UPDATE ea_direct_setups SET expires_at='2000-01-01' WHERE id=?`).run(setup.id);
          if(race==='lock-expired')f.sqlite.prepare(`UPDATE ea_direct_setups SET lock_until='2000-01-01' WHERE id=?`).run(setup.id);
          if(race==='collection-started')f.sqlite.exec(`INSERT INTO ea_direct_collection_jobs(id,league_id,connection_id,actor_id,session_id,mode,status,token_hash,expires_at) VALUES('racing-job','a','old','user-a','session-a','preview','queued','test-hash','2099-01-01')`);
        }
        return originalBatch(statements);
      };
      const response=await connectionPost(f.context('league-a',{action:'connect',setupId:setup.id,externalLeagueId:321}));
      assert.equal(raced,true);assert.equal(response.status,409);assert.equal((await response.json()).code,'SETUP_EXPIRED');
      assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM ea_direct_connections`).get().n,1);
      const old=f.sqlite.prepare(`SELECT status,credential_cipher FROM ea_direct_connections WHERE id='old'`).get();
      assert.equal(old.status,race==='disconnect'?'disconnected':'connected');
      assert.equal(old.credential_cipher,race==='disconnect'?null:'retained-cipher');
      assert.notEqual(f.sqlite.prepare(`SELECT stage FROM ea_direct_setups WHERE id=?`).get(setup.id).stage,'complete');
      assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM league_snapshots`).get().n,0);
    }finally{f.sqlite.close();}
  });
}
test('disconnect during EA code exchange cannot restore encrypted setup credentials',async()=>{
  const f=await fixture(),originalFetch=globalThis.fetch;try{
    const setup=await createEaSetup(f.state);let requests=0;
    globalThis.fetch=async()=>{
      requests++;
      if(requests===1)return Response.json({access_token:'test-only-token',refresh_token:'test-only-refresh',expires_in:3600});
      if(requests===2)return Response.json({pid_id:123});
      if(requests===3)return Response.json({entitlements:{entitlement:[{groupName:'MADDEN_27PS5',entitlementTag:'ONLINE_ACCESS',pidUri:'/pids/123'}]}});
      assert.equal((await connectionPost(f.context('league-a',{action:'disconnect'}))).status,200);
      return Response.json({personas:{persona:[{personaId:123,namespaceName:'ps3',displayName:'EA player'}]}});
    };
    const response=await connectionPost(f.context('league-a',{action:'exchange',setupId:setup.id,redirectUrl:`http://127.0.0.1/success?code=test-only-code&state=${setup.oauth_state}`}));
    assert.equal(requests,4);assert.equal(response.status,409);assert.equal((await response.json()).code,'SETUP_EXPIRED');
    const row=f.sqlite.prepare(`SELECT stage,payload_cipher FROM ea_direct_setups WHERE id=?`).get(setup.id);
    assert.equal(row.stage,'expired');assert.equal(row.payload_cipher,null);
  }finally{globalThis.fetch=originalFetch;f.sqlite.close();}
});

test('yearly setup may launch before preview and seals its explicit season confirmation',async()=>{
  const f=await fixture();
  try{
    f.env.COMPANION_EXPORTS={};
    let launches=0;
    f.env.FRANCHISE_IMPORT_WORKER={async fetch(){launches++;return Response.json({ok:true,id:'workflow'});}};
    f.sqlite.exec(`INSERT INTO ea_direct_connections (id,league_id,connected_by,status,platform,persona_id,persona_name,external_league_id,external_league_name,credential_cipher)
      VALUES ('connection-a','a','user-a','connected','ps5','persona-a','Owner','1234','League A','test-cipher');`);
    const weekly=await syncPost(f.context('league-a',{mode:'weekly'}));
    assert.equal(weekly.status,409);assert.equal(launches,0);
    const yearly=await syncPost(f.context('league-a',{mode:'yearly',sourceSeasonId:'2',confirmSeason:true}));
    assert.equal(yearly.status,200);assert.equal(launches,1);
    const publicJob=await yearly.json(),job=f.sqlite.prepare('SELECT * FROM ea_direct_collection_jobs').get();
    assert.equal(publicJob.mode,'yearly');assert.equal(publicJob.previewVerified,false);
    assert.equal(publicJob.state_cipher,undefined);assert.equal(publicJob.sourceSeasonId,undefined);
    assert.deepEqual(await openEa(f.env,`ea-job:a:${job.id}`,job.state_cipher),{confirmedSourceSeasonId:'2'});
    await assert.rejects(openEa(f.env,`ea-job:b:${job.id}`,job.state_cipher));
  }finally{f.sqlite.close()}
});


test('season mismatch finishes the EA job with safe diagnostics and preserves the connection',async()=>{
  const f=await fixture(),originalFetch=globalThis.fetch,originalDigest=crypto.subtle.digest.bind(crypto.subtle);
  try{
    const credential=await sealEa(f.env,'ea-connection:a:conn',{accessToken:'test-token',expiresAt:'2099-01-01'});
    f.sqlite.prepare(`INSERT INTO ea_direct_connections(id,league_id,connected_by,status,platform,persona_id,persona_name,external_league_id,external_league_name,credential_cipher) VALUES('conn','a','user-a','connected','ps5','123','Coach','1234','League',?)`).run(credential);
    f.sqlite.exec(`INSERT INTO franchise_seasons(id,league_id,source_system,source_franchise_id,source_season_id,game_release,display_name,season_year,status) VALUES('next','a','ea-madden-companion','1234','3','Madden NFL 27','2028',2028,'preview');
      INSERT INTO league_game_years(id,league_id,game_release,edition_year,display_name,status) VALUES('year','a','Madden NFL 27',27,'Madden NFL 27','active');
      INSERT INTO game_year_franchise_seasons(game_year_id,league_id,franchise_season_id) VALUES('year','a','next');`);
    const token='f'.repeat(64);
    f.sqlite.prepare(`INSERT INTO ea_direct_collection_jobs(id,league_id,connection_id,actor_id,session_id,mode,status,token_hash,expires_at) VALUES('job','a','conn','user-a','session-a','yearly','running',?,'2099-01-01')`).run(await hashToken(token));
    const responses=[{userLoginInfo:{sessionKey:'test-session',personaDetails:{personaId:123}}},{responseInfo:{value:{success:true,careerHubInfo:{seasonInfo:{seasonYear:2,calendarYear:2027,seasonWeekType:8,seasonWeek:16}},availableWeekInfoList:[]}}}];
    crypto.subtle.digest=(algorithm,bytes)=>String(algorithm).toUpperCase()==='MD5'?Promise.resolve(createHash('md5').update(Buffer.from(bytes)).digest()):originalDigest(algorithm,bytes);
    globalThis.fetch=async()=>{assert.ok(responses.length);return Response.json(responses.shift());};
    const ctx=()=>({params:{leagueSlug:'league-a'},env:{...f.env,COMPANION_EXPORTS:{}},request:new Request('https://franchisehq.app/api/leagues/league-a/ea-direct/collect-step',{method:'POST',headers:{'content-type':'application/json','x-franchisehq-ea-collection-token':token},body:JSON.stringify({id:'job',cursor:0})})});
    const response=await stepPost(ctx()),body=await response.json();
    assert.equal(body.code,'EA_SEASON_MISMATCH',JSON.stringify(body));assert.equal(response.status,409);
    const row=f.sqlite.prepare("SELECT status,error_code,result_json,state_cipher FROM ea_direct_collection_jobs WHERE id='job'").get();
    assert.equal(row.status,'failed');assert.equal(row.error_code,'EA_SEASON_MISMATCH');assert.equal(row.state_cipher,null);
    assert.equal(JSON.parse(row.result_json).seasonDiagnostic.preparedYear,2028);
    assert.doesNotMatch(row.result_json,/test-token|test-session|1234/);
    assert.equal(f.sqlite.prepare("SELECT status FROM ea_direct_connections WHERE id='conn'").get().status,'connected');
    assert.equal((await stepPost(ctx())).status,409);
    assert.equal(f.sqlite.prepare("SELECT error_code FROM ea_direct_collection_jobs WHERE id='job'").get().error_code,'EA_SEASON_MISMATCH');
    assert.equal(responses.length,0);
  }finally{globalThis.fetch=originalFetch;crypto.subtle.digest=originalDigest;f.sqlite.close();}
});

async function renewalFixture(){
  const f=await fixture();
  const credential=await sealEa(f.env,'ea-connection:a:conn',{accessToken:'old-access',refreshToken:'old-refresh',expiresAt:'2000-01-01'});
  f.sqlite.prepare(`INSERT INTO ea_direct_connections(id,league_id,connected_by,status,platform,persona_id,persona_name,external_league_id,external_league_name,credential_cipher) VALUES('conn','a','user-a','connected','ps5','123','Coach','1234','League',?)`).run(credential);
  f.connection=()=>f.sqlite.prepare("SELECT * FROM ea_direct_connections WHERE id='conn'").get();
  return f;
}

test('idle renewal saves rotated credentials without collecting or publishing and is not repeated before due',async()=>{
  const {maintainEaConnections}=await import('../../functions/_lib/ea-renewal.js');
  const f=await renewalFixture(),original=globalThis.fetch;let requests=0;
  try{
    globalThis.fetch=async()=>{requests++;return Response.json({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600});};
    assert.equal((await maintainEaConnections(f.env,f.db)).status,'renewed');
    assert.equal((await openEa(f.env,'ea-connection:a:conn',f.connection().credential_cipher)).refreshToken,'new-refresh');
    assert.equal(f.connection().renewal_lease,null);
    assert.equal((await maintainEaConnections(f.env,f.db)).status,'idle');
    assert.equal(requests,1);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM ea_direct_collection_jobs').get().n,0);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM league_active_snapshots').get().n,0);
  }finally{globalThis.fetch=original;f.sqlite.close();}
});

test('foreground and background renewal share one lease; disconnect wins over a late renewal',async()=>{
  const {renewEaConnection}=await import('../../functions/_lib/ea-renewal.js');
  for(const disconnect of [false,true]){
    const f=await renewalFixture();let release,started;
    const waiting=new Promise(resolve=>{started=resolve;});
    const client={refresh:async()=>{started();return new Promise(resolve=>{release=resolve;});}};
    try{
      const original=f.connection();const first=renewEaConnection(f.env,f.db,original,{client});
      await waiting;
      await assert.rejects(renewEaConnection(f.env,f.db,original,{client}),e=>e.code==='EA_RENEWAL_BUSY'&&e.retryable);
      if(disconnect)f.sqlite.exec("UPDATE ea_direct_connections SET status='disconnected',credential_cipher=NULL WHERE id='conn'");
      release({accessToken:'fresh',refreshToken:'fresh-refresh',expiresAt:new Date(Date.now()+3600000).toISOString()});
      if(disconnect){await assert.rejects(first,e=>e.code==='EA_RECONNECT_REQUIRED');assert.equal(f.connection().credential_cipher,null);}
      else{await first;await assert.rejects(renewEaConnection(f.env,f.db,original,{client}),e=>e.code==='EA_RENEWAL_BUSY');}
    }finally{f.sqlite.close();}
  }
});

test('maintenance skips running collections and revoked commissioner access, and retains transient failures for retry',async()=>{
  const {maintainEaConnections}=await import('../../functions/_lib/ea-renewal.js');
  const f=await renewalFixture(),original=globalThis.fetch;
  try{
    let requests=0;globalThis.fetch=async()=>{requests++;return Response.json({error:'temporarily_unavailable'},{status:503});};
    f.sqlite.exec("UPDATE league_memberships SET active=0");
    assert.equal((await maintainEaConnections(f.env,f.db)).status,'idle');
    f.sqlite.exec("UPDATE league_memberships SET active=1");
    f.sqlite.exec("INSERT INTO ea_direct_collection_jobs(id,league_id,connection_id,actor_id,session_id,mode,status,token_hash,expires_at) VALUES('job','a','conn','user-a','session-a','weekly','running','hash','2099-01-01')");
    assert.equal((await maintainEaConnections(f.env,f.db)).status,'idle');assert.equal(requests,0);
    f.sqlite.exec("UPDATE ea_direct_collection_jobs SET status='completed'");
    assert.equal((await maintainEaConnections(f.env,f.db)).status,'deferred');
    assert.equal(f.connection().status,'connected');assert.equal(f.connection().renewal_lease,null);
    assert.ok(Date.parse(f.connection().next_renewal_at+'Z')>Date.now());
    assert.equal((await maintainEaConnections(f.env,f.db)).status,'idle');assert.equal(requests,1);
  }finally{globalThis.fetch=original;f.sqlite.close();}
});

test('permanent renewal failure immediately stops a collection and marks only its connection for reconnect',async()=>{
  const f=await renewalFixture(),original=globalThis.fetch;
  try{
    const token='f'.repeat(64);let requests=0;
    f.sqlite.prepare(`INSERT INTO ea_direct_collection_jobs(id,league_id,connection_id,actor_id,session_id,mode,status,token_hash,expires_at) VALUES('job','a','conn','user-a','session-a','weekly','running',?,'2099-01-01')`).run(await hashToken(token));
    globalThis.fetch=async()=>{requests++;return Response.json({error:'invalid_request',error_description:'private-refresh'},{status:400});};
    const ctx=()=>({params:{leagueSlug:'league-a'},env:f.env,request:new Request('https://franchisehq.app/api/leagues/league-a/ea-direct/collect-step',{method:'POST',headers:{'content-type':'application/json','x-franchisehq-ea-collection-token':token},body:JSON.stringify({id:'job',cursor:0})})});
    const result=await (await stepPost(ctx())).json();
    assert.equal(result.code,'EA_RECONNECT_REQUIRED');assert.equal(result.retryable,false);
    const row=f.sqlite.prepare("SELECT * FROM ea_direct_collection_jobs WHERE id='job'").get();
    assert.equal(row.status,'failed');assert.equal(row.state_cipher,null);assert.ok(row.completed_at);
    assert.equal(f.connection().status,'reconnect-required');
    assert.equal(publicEaJob(row).diagnostic.step,'token-refresh');
    assert.doesNotMatch(JSON.stringify(publicEaJob(row)),/private-refresh|credential_cipher|old-access/);
    await stepPost(ctx());assert.equal(requests,1);
  }finally{globalThis.fetch=original;f.sqlite.close();}
});
