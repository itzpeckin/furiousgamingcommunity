import vm from 'node:vm';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../../', import.meta.url);

async function source(file) {
  return readFile(new URL(file, root), 'utf8');
}

function releaseBlock(styles) {
  const marker = '/* FranchiseHQ 7.4.4.2 — intentional phone/tablet composition */';
  const index = styles.lastIndexOf(marker);
  assert.notEqual(index, -1, '7.4.4.2 mobile composition block is registered');
  return styles.slice(index);
}

test('Command Center places live import and quick controls in responsive adjacent columns', async () => {
  const [ui,css,importer]=await Promise.all([source('trade-module.js'),source('app/league-layout.css'),source('league-engine/one-click-import.js')]);
  const overview=ui.slice(ui.indexOf('function renderCommissionerOverview'),ui.indexOf('function renderCommissionerAudit'));
  assert.match(overview,/hq-metrics[\s\S]*hq-grid[\s\S]*hq-import[\s\S]*eaDirect[\s\S]*renderCompactPanel[\s\S]*hq-switch-list[\s\S]*renderLeagueDataSelector\(dataSourceState\)/);
  assert.match(css,/\.hq-grid \{[^}]*grid-template-columns:minmax\(0,1\.55fr\) minmax\(265px,1fr\)/);
  assert.match(css,/\.hq-grid>div \{ grid-column:auto!important/);
  assert.match(css,/@media\(max-width:760px\)[\s\S]*:is\(\.hq-grid,\.hq-directory-top\) \{ grid-template-columns:minmax\(0,1fr\)/);
  assert.match(importer,/role="progressbar"[\s\S]*aria-valuenow/);
});

test('new-league import uses a readable empty state and phone-sized progress details', async () => {
  const [importer,styles]=await Promise.all([source('league-engine/one-click-import.js'),source('styles.css')]);
  const release=styles.slice(styles.lastIndexOf('/* FranchiseHQ 8.0.3 — readable first-import and optional yearly schedule controls */'));
  assert.match(importer,/awaitingFirstLiveImport\?`<section class="commissioner-import-empty-state"/);
  assert.match(importer,/No live snapshot yet/);
  assert.match(importer,/View all import steps/);
  assert.match(release,/@media\(max-width:700px\)[\s\S]*\.commissioner-import-progress-block--modern \.commissioner-import-phase-list\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\);overflow:visible/);
  assert.match(release,/@media\(max-width:460px\)[\s\S]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(release,/\.commissioner-yearly-schedule__actions\{display:grid!important/);
});

test('active routes share an intentional phone composition without page-wide horizontal scrolling', async () => {
  const [html, app, trade, styles] = await Promise.all([
    source('index.html'),
    source('app.js'),
    source('trade-module.js'),
    source('styles.css')
  ]);
  const mobile = releaseBlock(styles);

  assert.match(html, /<meta\s+name="viewport"\s+content="width=device-width,\s*initial-scale=1(?:\.0)?"/i);
  assert.match(mobile, /@media\(max-width:900px\)/);
  assert.match(mobile, /\.page-content\s*\{[^}]*overflow-x:clip/s);
  assert.match(mobile, /\.table-wrap[\s\S]*overflow-x:auto!important/);
  assert.match(mobile, /\.page-heading\s*\{[^}]*flex-direction:column/s);
  assert.match(mobile, /\.filter-bar\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/s);

  for (const route of [
    'home', 'teams', 'players', 'stats', 'schedule', 'standings',
    'transactions', 'trade-center', 'trade-block', 'history', 'rules', 'commissioner'
  ]) {
    assert.ok(
      app.includes(`'${route}'`) || app.includes(`\`${route}`) || trade.includes(`'${route}'`) || trade.includes(`\`${route}`),
      `${route} remains registered in an active renderer or navigation flow`
    );
  }
  for (const layout of ['leader-grid', 'schedule-grid', 'division-grid', 'playoff-grid', 'content-grid', 'news-grid']) {
    assert.ok(mobile.includes(`.${layout}`), `${layout} has an explicit phone composition`);
  }
});

test('Player Card phone layout separates portrait, overall, identity, tabs, and scrollable data', async () => {
  const [app, styles] = await Promise.all([source('app.js'), source('styles.css')]);
  const mobile = releaseBlock(styles);

  assert.match(app, /canonical-player-hero canonical-player-hero--approved/);
  assert.match(app, /canonical-player-hero__image/);
  assert.match(app, /canonical-player-hero__identity/);
  assert.match(app, /canonical-player-hero__overall/);
  assert.match(mobile, /grid-template-areas:"portrait overall" "identity identity"!important/);
  assert.match(mobile, /\.canonical-player-hero--approved \.canonical-player-hero__image\s*\{[^}]*position:relative!important[^}]*inset:auto!important/s);
  assert.match(mobile, /\.canonical-player-hero--approved \.canonical-player-hero__identity\s*\{[^}]*grid-area:identity[^}]*padding:0!important/s);
  assert.match(mobile, /\.canonical-player-tabs--approved\s*\{[^}]*overflow-x:auto/s);
  assert.match(mobile, /\.canonical-game-log-table table,[\s\S]*width:max-content/s);
  assert.match(mobile, /\[data-value-card-modal\] \.value-card-dialog\s*\{[^}]*height:100dvh/s);
  assert.match(app, /canonical-dashboard-card canonical-dashboard-card--abilities/);
  assert.match(app, /class="canonical-ability-list" role="list" tabindex="0"/);
  assert.match(mobile, /\.canonical-dashboard-card--abilities \.canonical-ability-list\{[^}]*max-height:[^;]+;[^}]*overflow-y:auto/s);
  assert.match(mobile, /grid-template-rows:minmax\(0,auto\) auto minmax\(0,1fr\)!important/);

  const marker = styles.lastIndexOf('/* FranchiseHQ 7.4.4.2 — intentional phone/tablet composition */');
  const legacyAbsolute = styles.slice(0, marker).lastIndexOf('.canonical-player-hero__image{');
  const mobileRelative = styles.lastIndexOf('.canonical-player-hero--approved .canonical-player-hero__image');
  assert.ok(mobileRelative > marker && marker > legacyAbsolute, 'phone portrait override follows every legacy absolute-position rule');
});

test('Player Card desktop details are bounded by Ratings with contained long-form panels', async () => {
  const [app, styles] = await Promise.all([source('app.js'), source('styles.css')]);
  const release = styles.slice(styles.lastIndexOf('/* FranchiseHQ 7.5.5.3 — ratings-bounded desktop Player Card details. */'));
  const sideRail = app.slice(app.indexOf('function canonicalPlayerSideRail'), app.indexOf('function openCanonicalLivePlayerCard'));
  const tabMarkup = app.slice(app.indexOf('canonical-player-tabs canonical-player-tabs--approved'), app.indexOf('canonical-player-panels canonical-player-panels--approved'));

  assert.match(sideRail, /canonical-dashboard-card--abilities/);
  assert.match(sideRail, /canonical-dashboard-card--contract/);
  assert.doesNotMatch(sideRail, /canonical-dashboard-card--transactions/);
  assert.match(tabMarkup, /\['transactions','Transaction History'\]/);
  assert.match(release, /@media\(min-width:1181px\)/);
  assert.match(release, /\.canonical-player-dashboard__center,\s*\.canonical-player-dashboard__rail\s*\{[^}]*position:relative[^}]*overflow:hidden/s);
  assert.match(release, /\.canonical-player-dashboard__center>\.canonical-dashboard-stack,\s*\.canonical-player-dashboard__rail>\.canonical-dashboard-stack\s*\{[^}]*position:absolute[^}]*inset:0/s);
  assert.match(release, /\.canonical-details-game-log-scroll\s*\{[^}]*height:100%[^}]*overflow:auto/s);
  assert.match(release, /\.canonical-dashboard-card--contract \.canonical-contract-grid--compact\s*\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)!important/s);
  const contractPanel = app.slice(app.indexOf('function canonicalContractPanel'), app.indexOf('function canonicalTransactionHistory'));
  assert.doesNotMatch(contractPanel, /Current Salary/);
  assert.match(contractPanel, /Total Release Penalty/);
  assert.ok(contractPanel.indexOf('Total Release Penalty') < contractPanel.indexOf('Total Contract'), 'release penalty stays visible near Cap Hit');
});

test('Teams & Owners keeps assignment and trade controls available in the responsive directory', async () => {
  const [ui,css]=await Promise.all([source('trade-module.js'),source('app/league-layout.css')]);
  const teams=ui.slice(ui.indexOf('function renderCommissionerTeamsV743'),ui.indexOf('function activeScheduleRows'));
  assert.match(teams,/hq-team-table/);
  assert.match(teams,/class="button button--ghost button--small commissioner-team-manage"[^>]*data-open-ownership=/);
  assert.match(teams,/aria-label="Manage \$\{escapeHtml\(team\.fullName\)\} owner assignment"/);
  for(const feature of ['Save Assignment','Remove from Team','Revoke Access']) assert.ok(ui.includes(feature));
  assert.match(teams,/data-open-team-trades/);
  assert.match(teams,/Trades Available/);
  assert.match(css,/\.hq-table-scroll \{ max-width:100%; overflow:auto/);
  assert.match(css,/@media\(max-width:760px\)[^{]*\{[^}]*\.hq-team-table \[data-open-ownership\][^}]*min-height:44px!important/);
});

test('League Home rushing leaders include Madden halfbacks', async () => {
  const app=await source('app.js');
  assert.match(app,/rushing:\s*\{\s*positions:\['RB','HB','FB','QB'\]/);
});

test('team Depth Chart supports two-axis phone scrolling and a grouped table view', async () => {
  const [app,styles]=await Promise.all([source('app.js'),source('styles.css')]);
  const release=styles.slice(styles.lastIndexOf('/* FranchiseHQ 7.5.7 — mobile depth-chart navigation and grouped table view */'));

  assert.match(app,/depthChartView:\s*'formation'/);
  assert.match(app,/data-depth-chart-view="formation"/);
  assert.match(app,/data-depth-chart-view="table"/);
  for(const group of [
    'Quarterbacks','Running Backs & Fullbacks','Wide Receivers & Tight Ends','Offensive Linemen',
    'Defensive Tackles','Edge','Linebackers','Secondary','Kickers & Punters'
  ])assert.ok(app.includes(`'${group}'`),`${group} is present in the grouped depth table`);
  for(const column of ['Position','Player Name','Overall','Age','Height','Weight','Development']){
    assert.match(app,new RegExp(`<th>${column}<\\/th>`));
  }
  assert.match(app,/positionPlayers\.sort\(sortDepth\)\.slice\(0,3\)/);
  assert.match(release,/\.depth-formation-scroll\{[^}]*overflow:auto[^}]*overscroll-behavior:contain[^}]*touch-action:pan-x pan-y/s);
  assert.match(release,/@media\(max-width:760px\)[\s\S]*\.depth-formation-scroll\{[^}]*max-height:72svh/s);
  assert.match(release,/\.depth-formation-canvas\{[^}]*width:max-content[^}]*min-width:1180px/s);
  assert.match(release,/\.depth-chart-table-wrap\{[^}]*overflow-x:auto/s);
});

test('Player Card and depth table retain and format canonical Madden height and weight', async () => {
  const app=await source('app.js');
  assert.match(app,/heightInches:Number\(player\.heightInches\?\?source\.heightInches\?\?source\.height_inches/);
  assert.match(app,/weightLbs:Number\(player\.weightLbs\?\?source\.weightLbs\?\?source\.weight_lbs/);
  assert.match(app,/height: formatRosterHeight\(player\?\.heightInches \?\? raw\.heightInches \?\? raw\.height_inches \?\? raw\.height\)/);
  assert.match(app,/weight: formatRosterWeight\(player\?\.weightLbs \?\? raw\.weightLbs \?\? raw\.weight_lbs \?\? raw\.weight\)/);
  assert.match(app,/Math\.floor\(inches\/12\)/);
  assert.match(app,/\$\{escapeHtml\(player\.weight\)\} lbs/);
});

test('closing a loading matchup keeps it closed when its directory request finishes', async () => {
  const app=await source('app.js'),styles=await source('styles.css');
  const opening=app.slice(app.indexOf('  const matchupColdDiagnostics='),app.indexOf('  function preloadScheduleMatchupData('));
  const detail=app.slice(app.indexOf('  function openDetail(html)'),app.indexOf('  function setRoute(route'));
  assert.ok(opening.includes('async function openMatchupCard'));
  let resolveDirectory,unlocked=0,opens=0;
  const content={innerHTML:''},attributes={};
  const context=vm.createContext({
    performance,routeBase:route=>route.split('/')[0],currentAppRoute:()=> 'schedule',console:{info(){},error(){}},detailContent:content,
    detailModal:{classList:{add(){opens++},remove(){}},setAttribute(k,v){attributes[k]=v}},
    body:{style:{}},unlockBody(){unlocked++},showToast(){throw Error('Closed matchup must not produce an error toast')},
    findCachedMatchupGame:()=>null,
    loadLiveTeamDirectory:()=>new Promise(resolve=>{resolveDirectory=resolve})
  });
  vm.runInContext(opening+'\n'+detail,context);
  const pending=vm.runInContext('openMatchupCard("uncached-game")',context);
  assert.match(content.innerHTML,/Opening matchup/);
  assert.match(content.innerHTML,/Back to Schedule/);
  vm.runInContext('closeDetail()',context);
  resolveDirectory();await pending;
  assert.equal(opens,1);assert.equal(content.innerHTML,'');assert.equal(attributes['aria-hidden'],'true');assert.equal(unlocked,1);
  assert.match(styles,/\.detail-dialog:has\(\[data-matchup-modal\]\)>\.detail-close\{display:none!important/);
});

test('live schedule follows current league week, preserves manual browsing, and displays standings records',async()=>{
 const app=await source('app.js');
 const shape=app.slice(app.indexOf('  function liveTeamUiShape('),app.indexOf('  function normalizeLiveDevelopment('));
 const schedule=app.slice(app.indexOf('  async function renderSchedule()'),app.indexOf('  function renderGameCard('));
 let slug='first',current={phase:'regular',week:15,seasonYear:2027,displayLabel:'Week 15'};
 const state={scheduleWeek:8,schedulePhase:'regular',scheduleTeam:'All'},pageContent={innerHTML:''};
 const teams=[{id:'1',displayName:'Dolphins',abbreviation:'MIA'},{id:'2',displayName:'Cowboys',abbreviation:'DAL'}];
 const standings=[{teamId:'1',wins:8,losses:5,ties:1},{teamId:'2',wins:10,losses:4,ties:0}];
 const games=[4,8,15,16].map(week=>({id:String(week),week,stage:'regular',awayTeamId:'1',homeTeamId:'2',awayScore:21,homeScore:24,status:'final'}));
 const sandbox={state,pageContent,window:{FranchiseHQ:{leagueTenant:{getCurrentLeague:()=>({slug})}}},
 preloadScheduleMatchupData(){},liveReadModel:()=>({getState:async()=>'live',getSnapshot:async()=>({seasonYear:2027}),getTeams:async()=>teams,getStandings:async()=>standings,getSchedule:async()=>games}),
 authoritativeSeasonContext:()=>current,liveGameShape:x=>x,scheduleService:()=>({}),routeBase:x=>x,currentAppRoute:()=>'schedule',
 officialRating:()=>null,firstNumericValue:()=>null,decodeTeamStreak:()=>'',safeTeamSlug:x=>x,liveTeamOwnerName:()=>'',
 escapeHtml:String,scheduleConfidenceModel:()=>null,renderScheduleConfidenceHeader:()=>'',renderScheduleGameConfidence:()=>'',canonicalScheduleLabel:()=>'',renderTeamMark:()=>'',liveMatchupGames:new Map()};
 vm.createContext(sandbox);vm.runInContext(shape+schedule+';globalThis.render=renderSchedule;',sandbox);
 await sandbox.render();assert.equal(state.scheduleWeek,15);assert.match(pageContent.innerHTML,/>8-5-1</);assert.match(pageContent.innerHTML,/>10-4</);
 state.scheduleWeek=8;await sandbox.render();assert.equal(state.scheduleWeek,8);
 current={...current,week:16};await sandbox.render();assert.equal(state.scheduleWeek,16);
 slug='second';current={...current,week:4};await sandbox.render();assert.equal(state.scheduleWeek,4);
});

test('unchanged authentication refreshes cannot repeatedly replace commissioner controls',async()=>{
 const app=await source('app.js');
 const handler=app.slice(app.indexOf('  let protectedRouteAuthScope='),app.indexOf("  window.addEventListener('franchisehq:trade-ready'"));
 let listener,renders=0;
 const sandbox={window:{addEventListener:(_name,fn)=>listener=fn},syncCommissionerAccess(){},routeBase:x=>x,currentAppRoute:()=>'commissioner',renderRoute:()=>renders++};
 vm.createContext(sandbox);vm.runInContext(handler,sandbox);
 const auth={status:'ready',authenticated:true,user:{id:'owner'},membership:{role:'commissioner',leagueId:'a'},capabilities:['manage']};
 listener({detail:{...auth,source:'refresh-succeeded'}});assert.equal(renders,1);
 for(let i=0;i<3;i++){listener({detail:{...auth,source:'refresh-started'}});listener({detail:{...auth,source:'refresh-succeeded'}});}
 assert.equal(renders,1);
 listener({detail:{...auth,membership:{role:'commissioner',leagueId:'b'},source:'refresh-succeeded'}});assert.equal(renders,2);
});

test('every scheduled NFL pairing shows the away player on the left and the home player on the right', async () => {
  const window={};
  const document={documentElement:{dataset:{}},querySelector(){return null},addEventListener(){}};
  vm.runInNewContext(await source('app/league-design.js'),{window,document});
  const {matchupPhoto,matchupArtwork}=window.FranchiseHQDesign;
  const originals='bal-cin buf-mia chi-gb dal-phi det-min hou-jax ind-ten kc-den lar-ari sea-sf'.split(' ');
  for(const pair of originals){
    const [away,home]=pair.split('-');
    const url='/assets/league-design/matchups/'+pair+'.webp';
    assert.equal(matchupPhoto(away,home),url);
    assert.equal(matchupPhoto(home,away),'');
    assert.equal((await readFile(new URL(url.slice(1),root))).toString('ascii',8,12),'WEBP');
  }
  const divisions={
    'afc-east':'buf mia ne nyj', 'afc-north':'bal cin cle pit', 'afc-south':'hou jax ind ten', 'afc-west':'kc den lac lv',
    'nfc-east':'dal phi nyg was', 'nfc-north':'chi gb det min', 'nfc-south':'atl car no tb', 'nfc-west':'sea sf lar ari'
  };
  const teams=Object.values(divisions).join(' ').split(' ');
  for(const division of Object.keys(divisions)){
    const bytes=await readFile(new URL('assets/league-design/faceoffs/'+division+'.webp',root));
    assert.equal(bytes.toString('ascii',8,12),'WEBP');
  }
  for(const away of teams)for(const homeTeam of teams){
    if(away===homeTeam)continue;
    const art=matchupArtwork(away.toUpperCase(),homeTeam.toUpperCase());
    if(originals.includes(away+'-'+homeTeam)){
      assert.ok(art.includes(matchupPhoto(away,homeTeam)));
      continue;
    }
    const halves=[...art.matchAll(/data-photo-team="([^"]+)" data-photo-side="([^"]+)" style="background-image:url\(\/assets\/league-design\/faceoffs\/([a-z-]+)\.webp\);background-position-x:([\d.]+)%"/g)];
    assert.deepEqual(halves.map(m=>[m[1],m[2]]),[[away,'away'],[homeTeam,'home']]);
    for(const [,team,,division,x] of halves){
      assert.equal(divisions[division].split(' ')[Math.round(Number(x)*3/100)],team);
    }
  }
  assert.equal(matchupArtwork('JAC','WSH'),matchupArtwork('jax','was'));
  assert.equal(matchupArtwork('LA','OAK'),matchupArtwork('lar','lv'));
  assert.equal(matchupArtwork('unknown','MIN'),'');
  const home=await source('app.js');
  assert.match(home,/matchupArtwork\(away.abbr,home.abbr\)/);
  assert.doesNotMatch(home,/matchupHelmet/);
});
