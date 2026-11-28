import { defaultGameplayRules, ABILITY_POSITIONS, abilityPositionWeight, abilityPositionWeights, validateGameplayRules } from '../../functions/_lib/gameplay-rules.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, walkFiles } from '../../tools/lib/project.mjs';
import { AUTH_CONSTANTS, hashToken } from '../../functions/_lib/auth.js';
import {
  normalizeRulesDocument,
  onRequestGet as getRules,
  onRequestPut as putRules
} from '../../functions/api/leagues/[leagueSlug]/rules.js';
import {
  onRequestGet as getCommissionerHq,
  onRequestPost as postCommissionerHq
} from '../../functions/api/leagues/[leagueSlug]/commissioner-hq.js';
import {
  onRequestDelete as deleteMembership,
  onRequestGet as getMemberships,
  onRequestPost as postMembership
} from '../../functions/api/leagues/[leagueSlug]/memberships.js';

async function migrationFiles() {
  return (await walkFiles()).filter(file => /^migrations\/\d+_.+\.sql$/.test(file)).sort();
}

async function applyFiles(database, files) {
  for (const file of files) database.exec(await readFile(path.join(ROOT, file), 'utf8'));
}

function d1(database) {
  return {
    prepare(sql) {
      let values = [];
      const statement = database.prepare(sql);
      const api = {
        bind(...next) { values = next; return api; },
        async first() { return statement.get(...values) || null; },
        async all() { return { results:statement.all(...values) }; },
        async run() {
          const result = statement.run(...values);
          return { success:true, meta:{ changes:Number(result.changes || 0) } };
        }
      };
      return api;
    },
    async batch(statements) {
      const results = [];
      database.exec('BEGIN');
      try {
        for (const statement of statements) results.push(await statement.run());
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

function seedLeague(database) {
  database.prepare(`INSERT INTO leagues
    (id,name,product_name,slug,current_season,current_week,public_status,tenant_status,timezone)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
      'league-command','Command League','FranchiseHQ','command-league',2026,10,
      'active','enabled','America/Chicago'
    );
}

async function seedIdentity(database, {id, role, teamId = null, token}) {
  database.prepare(`INSERT INTO users
    (id,discord_user_id,discord_username,display_name) VALUES (?,?,?,?)`)
    .run(id,`discord-${id}`,id,id === 'commissioner' ? 'Commissioner' : 'Team Owner');
  database.prepare(`INSERT INTO league_memberships
    (id,league_id,user_id,role,team_id,active) VALUES (?,?,?,?,?,1)`)
    .run(`membership-${id}`,'league-command',id,role,teamId);
  database.prepare(`INSERT INTO sessions
    (id,user_id,session_token_hash,expires_at) VALUES (?,?,?,?)`)
    .run(`session-${id}`,id,await hashToken(token),'2099-01-01T00:00:00.000Z');
}

function requestContext(db, token, endpoint, method = 'GET', body = null) {
  return {
    params:{leagueSlug:'command-league'},
    env:{DB:db},
    request:new Request(`https://franchisehq.app/api/leagues/command-league/${endpoint}`, {
      method,
      headers:{
        Cookie:`${AUTH_CONSTANTS.SESSION_COOKIE_NAME}=${token}`,
        ...(body ? {'content-type':'application/json'} : {})
      },
      ...(body ? {body:JSON.stringify(body)} : {})
    })
  };
}

test('migration 32 backfills the private Rules workspace without changing published Rules or league settings', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys=ON');
    const files = await migrationFiles();
    await applyFiles(database, files.filter(file => !file.includes('/0032_')));
    seedLeague(database);
    database.prepare(`INSERT INTO league_settings
      (league_id,revision,settings_json) VALUES (?,?,?)`)
      .run('league-command',7,'{"tradeLimit":4}');
    database.prepare(`INSERT INTO league_rules_documents
      (league_id,rules_json) VALUES (?,?)`)
      .run('league-command','{"categories":[{"id":"existing","title":"Existing","sections":[]}]}');

    await applyFiles(database, files.filter(file => file.includes('/0032_')));

    assert.equal(database.prepare(`SELECT revision FROM league_settings
      WHERE league_id='league-command'`).get().revision,7);
    assert.equal(database.prepare(`SELECT rules_json AS rulesJson FROM league_rules_documents
      WHERE league_id='league-command'`).get().rulesJson,
      '{"categories":[{"id":"existing","title":"Existing","sections":[]}]}');
    assert.deepEqual({...database.prepare(`SELECT revision,base_publication_revision AS basePublicationRevision,
      draft_rules_json AS draftRulesJson FROM league_rules_workspaces
      WHERE league_id='league-command'`).get()}, {
      revision:1,
      basePublicationRevision:1,
      draftRulesJson:'{"categories":[{"id":"existing","title":"Existing","sections":[]}]}'
    });
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM league_features
      WHERE league_id='league-command' AND enabled=1`).get().count,4);
    assert.equal(database.prepare('PRAGMA foreign_key_check').all().length,0);
  } finally {
    database.close();
  }
});

test('Rules drafts stay private, publishing is explicit, and stale commissioner revisions are rejected', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys=ON');
    await applyFiles(database, await migrationFiles());
    seedLeague(database);
    await seedIdentity(database,{id:'commissioner',role:'commissioner',token:'commissioner-token'});
    await seedIdentity(database,{id:'owner',role:'team_owner',teamId:'tb',token:'owner-token'});
    const published = {categories:[{id:'general',title:'General',sections:[{id:'conduct',title:'Conduct',rules:[{id:'rule-1',title:'Respect',text:'Respect every member.'}]}]}]};
    database.prepare(`INSERT INTO league_rules_documents
      (league_id,rules_json,updated_by_user_id) VALUES (?,?,?)`)
      .run('league-command',JSON.stringify(published),'commissioner');
    database.prepare(`INSERT INTO league_rule_publications
      (id,league_id,publication_revision,rules_json,published_by_user_id)
      VALUES (?,?,?,?,?)`).run('publication-1','league-command',1,JSON.stringify(published),'commissioner');
    database.prepare(`INSERT INTO league_rules_workspaces
      (league_id,revision,base_publication_revision,draft_rules_json,updated_by_user_id)
      VALUES (?,?,?,?,?)`).run('league-command',1,1,JSON.stringify(published),'commissioner');
    const db = d1(database);

    const ownerRead = await getRules(requestContext(db,'owner-token','rules'));
    const ownerPayload = await ownerRead.json();
    assert.equal(ownerRead.status,200);
    assert.equal(ownerPayload.workspace,undefined);
    assert.deepEqual(ownerPayload.rules,published);

    const draft = structuredClone(published);
    draft.categories[0].sections[0].rules[0].text = 'Respect every member and commissioner ruling.';
    const saved = await putRules(requestContext(db,'commissioner-token','rules','PUT',{
      action:'save-draft',revision:1,rules:draft
    }));
    const savedPayload = await saved.json();
    assert.equal(saved.status,200,JSON.stringify(savedPayload));
    assert.equal(savedPayload.workspace.revision,2);
    assert.equal(savedPayload.workspace.dirty,true);
    assert.deepEqual(JSON.parse(database.prepare(`SELECT rules_json AS rulesJson
      FROM league_rules_documents WHERE league_id='league-command'`).get().rulesJson),published);

    const stale = await putRules(requestContext(db,'commissioner-token','rules','PUT',{
      action:'save-draft',revision:1,rules:draft
    }));
    assert.equal(stale.status,409);
    assert.equal((await stale.json()).code,'RULES_REVISION_CONFLICT');

    const publication = await putRules(requestContext(db,'commissioner-token','rules','PUT',{
      action:'publish',revision:2,rules:draft
    }));
    const publicationPayload = await publication.json();
    assert.equal(publication.status,200,JSON.stringify(publicationPayload));
    assert.equal(publicationPayload.workspace.dirty,false);
    assert.equal(publicationPayload.publication.revision,2);
    assert.deepEqual((await (await getRules(requestContext(db,'owner-token','rules'))).json()).rules,
      normalizeRulesDocument(draft));
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM tenant_audit_events
      WHERE league_id='league-command'`).get().count,2);
  } finally {
    database.close();
  }
});

test('Commissioner HQ shares feature state through one guarded settings revision', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys=ON');
    await applyFiles(database, await migrationFiles());
    seedLeague(database);
    await seedIdentity(database,{id:'commissioner',role:'commissioner',token:'commissioner-token'});
    await seedIdentity(database,{id:'owner',role:'team_owner',teamId:'tb',token:'owner-token'});
    database.prepare(`INSERT INTO league_settings
      (league_id,revision,settings_json,updated_by_user_id) VALUES (?,?,?,?)`)
      .run('league-command',1,'{}','commissioner');
    const db = d1(database);

    const forbidden = await postCommissionerHq(requestContext(db,'owner-token','commissioner-hq','POST',{
      action:'feature',featureKey:'trade_center',enabled:false,revision:1
    }));
    assert.equal(forbidden.status,403);

    const response = await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',{
      action:'feature',featureKey:'trade_center',enabled:false,revision:1
    }));
    const payload = await response.json();
    assert.equal(response.status,200,JSON.stringify(payload));
    assert.equal(payload.settings.revision,2);
    assert.equal(payload.features.find(item => item.featureKey === 'trade_center').enabled,false);
    assert.equal(database.prepare(`SELECT enabled FROM league_features
      WHERE league_id='league-command' AND feature_key='trade_center'`).get().enabled,0);

    const stale = await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',{
      action:'feature',featureKey:'trade_block',enabled:false,revision:1
    }));
    assert.equal(stale.status,409);
    assert.equal(database.prepare(`SELECT enabled FROM league_features
      WHERE league_id='league-command' AND feature_key='trade_block'`).get(),undefined);

    const overview = await getCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq'));
    const overviewPayload = await overview.json();
    assert.equal(overview.status,200,JSON.stringify(overviewPayload));
    assert.equal(overviewPayload.release,'8.0.3');
    assert.equal(overviewPayload.memberships.active,2);
    assert.equal(overviewPayload.settings.revision,2);
    assert.equal(overviewPayload.operations.context.authority,'server-active-snapshot');
    assert.equal(overviewPayload.operations.context.state,'empty');
    assert.equal(overviewPayload.operations.checks.find(item => item.code === 'schema').status,'healthy');
    assert.equal(overviewPayload.operations.privacy.rawExportsLogged,false);
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM league_setting_revisions
      WHERE league_id='league-command' AND revision=2`).get().count,1);

    const quick = await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',{
      action:'quick-control',key:'calculatorEnabled',enabled:false,revision:2
    }));
    const quickPayload = await quick.json();
    assert.equal(quick.status,200,JSON.stringify(quickPayload));
    assert.equal(quickPayload.settings.revision,3);
    assert.equal(quickPayload.quickControls.calculatorEnabled,false);
    const settingsDocument = JSON.parse(database.prepare(`SELECT settings_json AS settingsJson
      FROM league_settings WHERE league_id='league-command'`).get().settingsJson);
    assert.equal(settingsDocument.tradeCenter.calculatorEnabled,false);
  } finally {
    database.close();
  }
});

test('Commissioner Operations retains exhausted Discord failures and queues only a tenant-safe trade sync retry', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys=ON');
    await applyFiles(database, await migrationFiles());
    seedLeague(database);
    await seedIdentity(database,{id:'commissioner',role:'commissioner',token:'commissioner-token'});
    await seedIdentity(database,{id:'owner',role:'team_owner',teamId:'tb',token:'owner-token'});
    database.prepare(`INSERT INTO discord_delivery_events
      (id,league_id,channel_id,event_type,resource_type,resource_id,visibility,payload_json,idempotency_key,status,attempts,last_error,updated_at)
      VALUES ('discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','league-command','trade-message-sync','trade-message-sync','trade_workflow',
        'trade-retained','private-channel','{"tradeId":"trade-retained","leagueSlug":"command-league"}',
        'trade-sync:exhausted-test','failed',5,'Discord trade synchronization requires retry for 2 destination(s).',datetime('now','-3 days'))`).run();
    database.prepare(`INSERT INTO discord_league_installations
      (id,league_id,discord_guild_id,application_id,status)
      VALUES ('installation-command','league-command','100000000000000001','100000000000000002','active')`).run();
    database.prepare(`INSERT INTO discord_delivery_destination_attempts
      (id,league_id,delivery_event_id,resource_id,attempt_number,destination_kind,event_type,visibility,outcome,error_code,error_status,error_message)
      VALUES ('attempt-retained','league-command','discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','trade-retained',5,
        'reviewer-direct-message','review-required','direct-message','failed','discord-http-403',403,'Discord API 403: Missing Access')`).run();
    const db=d1(database);

    const overview=await getCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq'));
    const overviewPayload=await overview.json();
    const failure=overviewPayload.operations.discordFailures[0];
    assert.equal(failure.id,'discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    assert.equal(failure.retryable,true,'unresolved exhausted failures do not age out after 24 hours');
    assert.equal(failure.diagnostics[0].errorCode,'discord-http-403');
    assert.equal(overviewPayload.attention.find(item=>item.code==='operations_discord_delivery')?.target,'audit',
      'Discord delivery alerts open the retained diagnostics and retry controls');

    const forbidden=await postCommissionerHq(requestContext(db,'owner-token','commissioner-hq','POST',{
      action:'retry-discord-delivery',deliveryId:'discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    }));
    assert.equal(forbidden.status,403);

    const queued=await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',{
      action:'retry-discord-delivery',deliveryId:'discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    }));
    const queuedPayload=await queued.json();
    assert.equal(queued.status,200,JSON.stringify(queuedPayload));
    assert.equal(queuedPayload.operations.discordFailures[0].retryPending,true);
    const retry=database.prepare(`SELECT status,payload_json AS payloadJson FROM discord_delivery_events
      WHERE id<> 'discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' AND resource_id='trade-retained'`).get();
    assert.equal(retry.status,'pending');
    assert.equal(JSON.parse(retry.payloadJson).retryOfDeliveryEventId,'discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    assert.equal(database.prepare(`SELECT status,last_error AS lastError FROM discord_delivery_events
      WHERE id='discord_delivery_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'`).get().lastError,
      'Discord trade synchronization requires retry for 2 destination(s).');
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM tenant_audit_events
      WHERE league_id='league-command' AND action='discord_delivery_retry_queued'`).get().count,1);
  } finally {
    database.close();
  }
});

test('Teams & Owners unassigns a member before league-scoped removal and preserves the global identity', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('PRAGMA foreign_keys=ON');
    await applyFiles(database, await migrationFiles());
    seedLeague(database);
    await seedIdentity(database,{id:'commissioner',role:'commissioner',token:'commissioner-token'});
    await seedIdentity(database,{id:'owner',role:'team_owner',teamId:'tb',token:'owner-token'});
    const db = d1(database);

    const unassigned = await postMembership(requestContext(db,'commissioner-token','memberships','POST',{
      action:'unassign',userId:'owner'
    }));
    assert.equal(unassigned.status,200,JSON.stringify(await unassigned.clone().json()));
    assert.deepEqual({...database.prepare(`SELECT active,team_id AS teamId FROM league_memberships
      WHERE league_id='league-command' AND user_id='owner'`).get()},{active:1,teamId:null});
    assert.ok(database.prepare(`SELECT revoked_at AS revokedAt FROM sessions WHERE user_id='owner'`).get().revokedAt);
    assert.equal(database.prepare(`SELECT event_type AS eventType FROM session_security_events
      WHERE user_id='owner' ORDER BY created_at DESC,rowid DESC LIMIT 1`).get().eventType,'membership_revoked');

    const removed = await deleteMembership(requestContext(db,'commissioner-token','memberships','DELETE',{
      action:'remove',userId:'owner'
    }));
    assert.equal(removed.status,200,JSON.stringify(await removed.clone().json()));
    assert.equal(database.prepare(`SELECT active FROM league_memberships
      WHERE league_id='league-command' AND user_id='owner'`).get().active,0);
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM users WHERE id='owner'`).get().count,1);
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM league_membership_audit
      WHERE league_id='league-command' AND subject_user_id='owner'`).get().count,2);
    assert.equal(database.prepare(`SELECT authorization_version AS version FROM league_memberships
      WHERE league_id='league-command' AND user_id='owner'`).get().version,3);

    const listing = await getMemberships(requestContext(db,'commissioner-token','memberships'));
    const payload = await listing.json();
    assert.equal(listing.status,200,JSON.stringify(payload));
    assert.deepEqual(payload.memberships.map(member => member.userId),['commissioner']);
  } finally {
    database.close();
  }
});

test('Rules input validation rejects empty text and duplicate identifiers', () => {
  assert.throws(() => normalizeRulesDocument({categories:[{
    id:'general',title:'General',sections:[{id:'conduct',title:'Conduct',rules:[{id:'rule-1',text:''}]}]
  }]}),/Rule text or an image is required/);
  assert.throws(() => normalizeRulesDocument({categories:[
    {id:'duplicate',title:'One',sections:[]},
    {id:'duplicate',title:'Two',sections:[]}
  ]}),/Duplicate category id/);
  const rich = normalizeRulesDocument({categories:[{
    id:'rich',title:'Rich',sections:[{id:'formatting',title:'Formatting',rules:[{
      id:'styled',title:'Styled',
      html:'<p><font face="Georgia" size="5" color="#22cc88">League <b>rule</b></font><script>alert(1)</script></p>'
    }]}]
  }]});
  assert.equal(rich.categories[0].sections[0].rules[0].html,
    '<p><span style="color:#22cc88;font-size:24px;font-family:Georgia">League <strong>rule</strong></span></p>');
  assert.equal(rich.categories[0].sections[0].rules[0].text,'League rule');
});

test('Commissioner HQ exposes the complete command shell and phone-safe presentation', async () => {
  const [ui, styles, app, importer] = await Promise.all([
    readFile(path.join(ROOT,'trade-module.js'),'utf8'),
    readFile(path.join(ROOT,'styles.css'),'utf8'),
    readFile(path.join(ROOT,'app.js'),'utf8'),
    readFile(path.join(ROOT,'league-engine/one-click-import.js'),'utf8')
  ]);
  for (const workspace of ['overview','teams','controls','rules','audit']) {
    assert.match(ui,new RegExp(`commissionerTabButton\\('${workspace}'`));
  }
  assert.match(ui,/const COMMISSIONER_TABS=\['overview','teams','controls','rules','audit'\]/);
  assert.match(ui,/requestedValue==='league-data'\?'overview'/);
  assert.match(ui,/renderLeagueDataSelector\(dataSourceState\)/);
  assert.match(ui,/data-command-focus-source/);
  assert.match(ui,/renderArchiveSeasonPanel\(\)/);
  assert.match(ui,/commissioner-command-column--import[\s\S]*commissioner-import-followups[\s\S]*commissioner-command-panel--attention[\s\S]*renderArchiveSeasonPanel\(\)[\s\S]*commissioner-command-column--secondary/);
  assert.match(styles,/\.commissioner-command-column--secondary\{grid-column:span 7\}/);
  assert.doesNotMatch(styles,/\.commissioner-command-grid--refined>\.commissioner-archive-card\{grid-column:1\/-1\}/);
  assert.match(ui,/League operations and the items that genuinely need your attention/);
  assert.match(ui,/Teams & Owners/);
  assert.match(ui,/data-commissioner-quick-control="\$\{key\}"/);
  assert.match(ui,/Enable Confidence Pool/);
  assert.match(ui,/data-unassign-league-member/);
  assert.match(ui,/data-remove-league-member/);
  assert.match(ui,/Rules Studio/);
  assert.match(ui,/data-rule-richtext/);
  assert.match(ui,/data-rule-media-upload/);
  assert.match(ui,/Audit & Revisions/);
  assert.match(ui,/Retry Failed Copies/);
  assert.match(ui,/data-retry-discord-delivery/);
  assert.match(ui,/Unresolved items remain here until they are fixed or explicitly resolved/);
  assert.match(ui,/window\.FranchiseHQ\?\.currentSeasonContext/);
  assert.match(styles,/@media\(max-width:760px\)/);
  assert.match(styles,/\.commissioner-tabs--command\{display:flex;overflow-x:auto/);
  assert.match(styles,/\.commissioner-feature-grid\{grid-template-columns:1fr\}/);
  assert.doesNotMatch(ui,/return `\$\{base\}\$\{window\.FranchiseHQ\?\.liveTradeCenter\?\.renderCommissionerManagement/);
  assert.match(ui,/querySelector\('\.discord-command-summary'\)\?\.remove\(\)/);
  assert.match(ui,/restoreCommissionerTabViewport\(tab\)/);
  assert.match(ui,/Connect Discord/);
  assert.match(ui,/No IDs or manual mapping/);
  assert.doesNotMatch(ui,/data-discord-guild-id/);
  assert.match(ui,/aria-current="page"/);
  assert.match(styles,/\.commissioner-import-primary-actions\{display:grid/);
  assert.match(styles,/\.commissioner-latest-snapshot/);
  assert.match(styles,/@media\(max-width:460px\).*commissioner-import-summary\{grid-template-columns:1fr\}/s);
  assert.match(ui,/class="commissioner-team-owner"/);
  assert.match(ui,/class="commissioner-team-role"/);
  assert.match(ui,/class="commissioner-team-status"/);
  assert.match(ui,/aria-label="Manage \$\{escapeHtml\(team\.fullName\)\} owner assignment"/);
  assert.match(ui,/data-open-team-trades/);
  assert.match(ui,/Trades Available/);
  assert.match(ui,/renderTeamTradeUsage/);
  assert.match(styles,/\.commissioner-directory-panel \.ownership-table-head,\.commissioner-directory-panel \.ownership-team-row\{grid-template-columns:[^}]+minmax\(104px,auto\)/);
  assert.match(styles,/@media\(max-width:1180px\)[\s\S]*?grid-template-areas:"franchise manage" "owner owner" "role status"/);
  assert.match(styles,/\.commissioner-directory-panel \.commissioner-team-row>span:nth-child\(2\),\.commissioner-directory-panel \.commissioner-team-row>span:nth-child\(3\),\.commissioner-directory-panel \.commissioner-team-row>span:nth-child\(4\)\{display:grid\}/);
  assert.match(styles,/@media\(max-width:560px\)[\s\S]*?\.ownership-member-actions \.button\{width:100%;min-height:44px\}/);
  assert.match(styles,/grid-template-areas:"franchise franchise" "owner owner" "role status" "trades trades" "manage manage"!important/);
  assert.match(styles,/@media\(max-width:700px\)[^{]*\{[^}]*\.commissioner-operations-health/s);
  assert.match(app,/function applyLeagueFeaturePresentation\(\)/);
  assert.match(app,/const officialFeaturedGameId=officialGotwId\(currentWeek\)/);
  assert.match(app,/hasOfficialFeaturedGame&&String\(featured.id\)===String\(officialFeaturedGameId\)\?'★ Game of the Week':'Featured Matchup'/);
  const compactImporter=importer.slice(importer.indexOf('function renderCompactPanel'),importer.indexOf('function renderPanel'));
  assert.match(compactImporter,/class="commissioner-import-glance"/);
  assert.match(compactImporter,/<summary>Latest import details<\/summary>/);
  assert.doesNotMatch(compactImporter,/<small>Click to live<\/small>/);
  assert.doesNotMatch(compactImporter,/<small>Atomic activation<\/small>/);
  assert.match(app,/A league commissioner has turned this feature off/);
  const rulesMedia = await readFile(path.join(ROOT,'functions/api/leagues/[leagueSlug]/rules-media/[[mediaId]].js'),'utf8');
  assert.match(rulesMedia,/requireLeagueViewer/);
  assert.match(rulesMedia,/requireCommissioner/);
  assert.match(rulesMedia,/documentReferencesMedia/);
  assert.match(rulesMedia,/cache-control':'private, max-age=300/);
  const policyFiles=await Promise.all(['privacy','terms','retention','incidents'].map(name=>
    readFile(path.join(ROOT,`support/${name}/index.html`),'utf8')));
  for(const policy of policyFiles){
    assert.match(policy,/Release 7\.7\.1/);
    assert.match(policy,/\/support\/support\.css/);
  }
  assert.match(policyFiles[0],/does not sell personal data/i);
  assert.match(policyFiles[2],/No automatic deletion timetable is promised today/);
  assert.match(policyFiles[3],/Retry Failed Copies/);
});


test('commissioners save shared gameplay rules with revisions; owners can read but cannot change them',async()=>{
 const database=new DatabaseSync(':memory:');
 try{
  await applyFiles(database,await migrationFiles());seedLeague(database);
  await seedIdentity(database,{id:'commissioner',role:'commissioner',token:'commissioner-token'});
  await seedIdentity(database,{id:'owner',role:'team_owner',teamId:'tb',token:'owner-token'});
  const db=d1(database),before=await (await getCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq'))).json();
  const rules=defaultGameplayRules();rules.passing={enabled:true,stat:'passYds',comparison:'maximum',limit:400};rules.abilities={enabled:true,limit:5.25,traits:'xfactor-only',positionWeighting:'custom',positionWeights:{...abilityPositionWeights({}),QB:2,FB:0.5,K:0.25},policy:'strict'};
  const body={action:'gameplay-rules',revision:before.settings.revision,rules};
  assert.equal((await postCommissionerHq(requestContext(db,'owner-token','commissioner-hq','POST',body))).status,403);
  const response=await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',body));assert.equal(response.status,200);
  const saved=await response.json();assert.deepEqual(saved.gameplayRules,rules);
  assert.equal((await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',body))).status,409);
  const published=await (await getRules(requestContext(db,'owner-token','rules'))).json();assert.deepEqual(published.gameplayRules,rules);assert.match(published.gameplaySummary[1].text,/maximum: 400 passing yards/);
  const bad=structuredClone(body);bad.revision=saved.settings.revision;bad.rules.passing.stat='rushAtt';assert.equal((await postCommissionerHq(requestContext(db,'commissioner-token','commissioner-hq','POST',bad))).status,400);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM tenant_audit_events WHERE action='gameplay_rules_updated'").get().n,1);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM league_setting_revisions WHERE league_id=? AND revision=?').get('league-command',saved.settings.revision).n,1);
 }finally{database.close();}
});


test('ability counts default to one and support arbitrary per-position league weights',()=>{
 assert.equal(abilityPositionWeight('FB',defaultGameplayRules('other').abilities),1);
 assert.equal(abilityPositionWeight('FB',{positionWeighting:'half-specialists'}),0.5,'explicit legacy policies remain supported');
 const input=defaultGameplayRules();
 input.abilities.positionWeighting='custom';
 input.abilities.positionWeights={...abilityPositionWeights({}),QB:2,RB:0.25,LE:0.5,K:0};
 const saved=validateGameplayRules(input);
 assert.equal(abilityPositionWeight('QB',saved.abilities),2);
 assert.equal(abilityPositionWeight('HB',saved.abilities),0.25);
 assert.equal(abilityPositionWeight('LEDG',saved.abilities),0.5);
 assert.equal(abilityPositionWeight('K',saved.abilities),0);
 assert.equal(abilityPositionWeight('Unknown',saved.abilities),1);
 for(const value of [-1,Infinity,NaN,0.3,11,'0.5']){
   input.abilities.positionWeights.QB=value;assert.throws(()=>validateGameplayRules(input),/Position counts/);
 }
 input.abilities.positionWeights.QB=1;delete input.abilities.positionWeights.CB;
 assert.throws(()=>validateGameplayRules(input),/Position counts/);
 assert.ok(ABILITY_POSITIONS.includes('FS'));
});
