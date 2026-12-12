/* FHQ_BUILD: 8.0.11 */
(() => {
  'use strict';

  const HQ = window.FranchiseHQ;
  const VERSION = '8.2.26';
  const terminalStatuses = new Set(['complete', 'completed', 'ready', 'failed', 'cancelled']);
  const monitorRetryDelays = [5000, 10000, 20000, 30000, 30000];
  let context = null;
  let generation = 0;
  let state = null;
  let collection = null;
  let busy = false;
  let activeAction = '';
  let pointerHeld = false;
  let renderPending = false;
  let loading = false;
  let polling = false;
  let loaded = false;
  let errorMessage = '';
  let problem = null;
  let notice = '';
  let selectedPath = 'ea-direct';
  let selectedPersonaId = '';
  let selectedLeagueId = '';
  let seasonDraft = '';
  let settingsOpen = false;
  let scheduleOpen = false;
  let actionRevision = 0;
  let authScope = null;
  let pollTimer = null;
  let monitorFailures = 0;
  let refreshedExportId = null;
  let refreshingExportId = null;
  let exportRefreshFailed = false;
  const controllers = new Set();

  const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
  const slug = () => HQ?.leagueTenant?.getCurrentLeague?.()?.slug || null;
  const date = value => {
    if (!value) return 'Not yet collected';
    const parsed = new Date(value);
    return Number.isNaN(parsed.valueOf()) ? 'Unavailable' : parsed.toLocaleString();
  };
  const safeMessage = value => String(value || 'The connection request could not finish. Please try again.')
    .replace(/https?:\/\/\S+/gi, '[connection address]')
    .replace(/\b(?:access_token|refresh_token|authorization|code)\s*[:=]\s*\S+/gi, '[private sign-in information]');
  const personaId = item => String(item.id ?? item.personaId ?? '');
  const leagueId = item => String(item.id ?? item.externalLeagueId ?? item.leagueId ?? '');
  const currentAuthScope = () => {
    const auth = HQ.auth?.getSnapshot?.();
    return auth?.authenticated && auth.user?.id ? JSON.stringify([auth.user.id,auth.membership?.leagueId,
      auth.membership?.role,auth.membership?.authorizationVersion,auth.session?.id||auth.session?.sessionId]) : null;
  };

  function resetSelections() {
    selectedPersonaId = '';
    selectedLeagueId = '';
  }

  function resetContext() {
    generation += 1;
    context = slug();
    controllers.forEach(controller => controller.abort());
    controllers.clear();
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    monitorFailures = 0;
    refreshedExportId = null;
    refreshingExportId = null;
    exportRefreshFailed = false;
    state = null;
    collection = null;
    busy = false;
    activeAction = '';
    pointerHeld = false;
    renderPending = false;
    loading = false;
    polling = false;
    loaded = false;
    errorMessage = '';
    problem = null;
    notice = '';
    selectedPath = HQ?.leagueTenant?.getCurrentLeague?.()?.preferredExportMethod === 'companion' ? 'companion' : 'ea-direct';
    seasonDraft = '';
    settingsOpen = false;
    scheduleOpen = false;
    actionRevision += 1;
    authScope = currentAuthScope();
    resetSelections();
  }

  function ensureContext() {
    if (context !== slug()) resetContext();
    return {slug: context, generation};
  }

  const stillCurrent = token => token.slug === slug() && token.generation === generation;
  const previewVerified = () => Boolean(state?.weeklyReady || state?.previewVerified || state?.connection?.previewVerified);

  function recovery(error = {}, operation = 'connection') {
    const code = String(error.code || error.payload?.code || '');
    const status = Number(error.status || 0);
    const active = Boolean(collection && !terminalStatuses.has(collection.status));
    const result = {code, operation, referenceId: error.payload?.referenceId || error.referenceId, diagnostic:error.payload?.diagnostic || error.diagnostic,
      title: 'EA Direct needs attention', message: 'Check the connection status before trying this step again.',
      action: 'refresh', label: 'Check Connection'};
    // An FHQ HTTP 401 is not an EA authorization rejection (EA uses its own code).
    if (status === 401 && code !== 'EA_RECONNECT_REQUIRED') return {...result,
      title: 'Sign back into FHQ', message: 'Your FHQ session ended. Sign in, then check this collection. You do not need to reconnect EA.', action: 'sign-in', label: 'Sign In to FHQ'};
    if (status === 403) return {...result, title: 'Commissioner access required',
      message: 'Check that you are in the correct league. Ask a league owner to verify your role in People & Teams.', action: null};
    if (['EA_RECONNECT_REQUIRED', 'CREDENTIAL_UNAVAILABLE'].includes(code)) return {...result,
      title: 'Reconnect your EA account', message: 'Your EA sign-in needs to be renewed. Sign out of EA Direct, sign back in, select the same franchise, and run Collect League Data again. Previously imported data remains available.', action: 'begin', label: 'Reconnect EA Account'};
    if (['SETUP_EXPIRED', 'INVALID_STATE'].includes(code)) return {...result, title: 'Restart EA sign-in',
      message: 'This sign-in setup is no longer valid. Start a fresh sign-in and use the return address from that new attempt.', action: 'begin', label: 'Restart EA Sign-in'};
    if (['INVALID_REDIRECT', 'INVALID_CODE'].includes(code)) return {...result, title: 'Paste the complete EA return address',
      message: 'After signing in on EA, copy the full localhost success address from that tab into EA return address, then select Continue Connection.', action: null};
    if (['NOT_CONFIGURED', 'EA_NOT_CONFIGURED', 'EA_CONFIGURATION_ERROR', 'STORAGE_UNAVAILABLE', 'WORKER_UNAVAILABLE'].includes(code)) return {...result,
      title: 'FHQ cannot start the EA collector', message: 'FHQ could not access its collection service or storage. If this continues, copy the support details for FHQ support. Reconnecting EA will not repair this problem.', action: 'refresh', label: 'Check Connection'};
    if (code === 'EA_SCHEDULE_IMPORT_FAILED') return {...result, title: 'Schedule collected; import needs attention',
      message: 'Your schedule export was collected. Check import status below before starting another export.', action: 'import-status', label: 'Check Import Status'};
    if (code === 'EA_CURRENT_PERIOD_UNAVAILABLE' || code === 'EA_LEAGUE_ADVANCING') return {...result,
      title: code === 'EA_LEAGUE_ADVANCING' ? 'Madden is advancing the league' : 'EA has not confirmed the current season and week',
      message: 'Check the season and phase in Madden. If an advance is in progress, wait for it to finish. Do not archive another season or change the week to bypass this check. If it persists, copy the support details for FHQ support.',
      action: active ? 'check-collection' : 'retry-collection', label: active ? 'Check Collection' : 'Try Collection Again'};
    if (code === 'EA_SEASON_MISMATCH') {
      const diagnostic=error.seasonDiagnostic||error.payload?.seasonDiagnostic||{};
      const year=value=>Number.isInteger(Number(value))&&Number(value)>=1900&&Number(value)<=2200?Number(value):null;
      const preparedYear=year(diagnostic.preparedYear),reportedYear=year(diagnostic.reportedYear);
      const preparedAhead=preparedYear&&reportedYear&&preparedYear>reportedYear;
      const preparedBehind=diagnostic.reason==='archive-required'||preparedYear&&reportedYear&&preparedYear<reportedYear;
      const firstStep=preparedBehind
        ? `In Command Center, verify that ${preparedYear||'the current FHQ season'} is complete, then use Archive Season once to prepare the next season. If the new season is already prepared, refresh the controls instead.`
        : preparedAhead
          ? diagnostic.stage==='offseason'
            ? `Open the connected franchise in Madden. Finish the remaining ${reportedYear} offseason steps and advance to ${preparedYear} preseason. If Madden already shows ${preparedYear}, try the schedule import once to check EA's latest response.`
            : `Open the connected franchise in Madden and check its year and phase. Let any season advance finish. When Madden shows ${preparedYear}, try the schedule import once to check EA's latest response.`
          : 'Check the connected franchise, year and phase in Madden against the prepared season in Command Center. Use Archive Season only if Madden has advanced to the next year and the completed FHQ season has not been archived.';
      return {...result, seasonDiagnostic:diagnostic,
        title:preparedAhead?`${preparedYear} is prepared; EA reports ${reportedYear}`:preparedBehind?'Archive the completed FHQ season':'EA and FHQ seasons do not match',
        message:preparedAhead
          ? `FHQ is ready for ${preparedYear}, but EA's latest response still identifies ${reportedYear}${diagnostic.stage==='offseason'?' offseason':''}. Your archive is preserved. Archiving in FHQ does not advance the season in Madden.`
          : safeMessage(error.message||'EA did not identify the franchise season prepared in FHQ. Collection stopped before changing live league data.'),
        steps:[
          firstStep,
          'When Madden shows the prepared season, select Import Season Schedule. After it completes, select Collect League Update, Refresh, and Import Latest Export.',
          `If the season message returns after one attempt, copy the support details below for FHQ support. ${preparedAhead?'Do not archive again, change the season number, or reconnect EA to bypass this check.':'Once the new season is prepared, do not archive it again. Do not change the season number or reconnect EA to bypass this check.'}`
        ],action:preparedBehind?'archive':'schedule',label:preparedBehind?'Review Archive Season':'Go to Season Schedule'};
    }
    if (code === 'PREVIEW_REQUIRED') return {...result, title: 'Prepare the season schedule',
      message: 'Use Import Season Schedule. Once the schedule is ready, collect the league update.', action: 'schedule', label: 'Go to Season Schedule'};
    if (['COLLECTION_BUSY', 'SETUP_BUSY', 'EA_RENEWAL_BUSY'].includes(code)) return {...result,
      title: code === 'COLLECTION_BUSY' ? 'Collection already in progress' : 'EA sign-in already in progress',
      message: 'FHQ is already processing this step. Check its progress before trying again.',
      severity: 'status', action: active ? 'check-collection' : 'refresh', label: active ? 'Check Collection' : 'Check Connection'};
    if (active && operation === 'collection' && (['EA_TEMPORARILY_UNAVAILABLE', 'EA_CONNECTION_FAILED', 'EA_TIMEOUT'].includes(code)||(code==='EA_REQUEST_FAILED'&&error.retryable===true))) return {...result,
      title: 'Collection is retrying this step',
      message: 'FHQ hit a temporary problem with this collection step and is retrying it. Progress will update automatically. Your existing league data is unchanged.',
      severity: 'status', action: 'check-collection', label: 'Check Collection'};
    const stopped = collection?.status === 'failed' && operation === 'collection';
    if ((stopped || operation === 'start') && code==='EA_REQUEST_FAILED') return {...result,
      title:'EA rejected this request', message:safeMessage(error.message||'EA rejected this step. Copy the support details so FHQ support can check the failed request.'),
      action:'refresh',label:'Check Connection'};
    if (['EA_MADDEN_SESSION_REJECTED', 'EA_TEMPORARILY_UNAVAILABLE'].includes(code)) return {...result,
      title: code === 'EA_MADDEN_SESSION_REJECTED' ? 'Madden could not open the data session' : 'EA did not complete this data request',
      message: active ? 'The collection is still running. Check its progress before starting another attempt.' : 'EA was temporarily unavailable. Try the collection again. If it repeats, copy the support details for FHQ support. Keep your current EA connection.',
      action: active ? 'check-collection' : collection ? 'retry-collection' : 'refresh', label: active ? 'Check Collection' : collection ? 'Try Collection Again' : 'Check Connection'};
    if (operation === 'monitor' || operation === 'start') return {...result,
      title: 'Collection status is unavailable', message: 'FHQ cannot confirm collection progress right now. The collection may still be running. Check its status before reconnecting or starting another export.',
      checkRequired: true, action: collection?.id ? 'check-collection' : 'refresh', label: collection?.id ? 'Check Collection' : 'Check Collection Status'};
    if (collection && terminalStatuses.has(collection.status)) return {...result, title: 'Collection stopped',
      message: 'The export stopped before it completed. Check the error details, then try the collection again. If it repeats, copy the support details for FHQ support.', action: 'retry-collection', label: 'Try Collection Again'};
    if (code) result.message = safeMessage(error.message);
    return result;
  }

  function setProblem(error, operation) {
    errorMessage = safeMessage(error.message);
    problem = recovery(error, operation);
  }

  function currentProblem() {
    if(state?.status==='reconnect-required')return recovery({code:'EA_RECONNECT_REQUIRED',
      diagnostic:collection?.diagnostic,referenceId:collection?.id});
    return problem || (collection?.code || collection?.status === 'failed' ? recovery(collection, 'collection') : null);
  }

  function supportDetails(issue = currentProblem()) {
    // Only identifiers and known states, never the API payload or EA return address.
    const safeId = value => /^[a-zA-Z0-9_.:-]{1,150}$/.test(String(value || '')) ? value : 'Unavailable';
    const provider=issue?.diagnostic;
    const providerDetails=provider?`\nFailed step: ${safeId(provider.step)}\nEA HTTP status: ${safeId(provider.httpStatus)}\nEA response code: ${safeId(provider.providerCode)}`:'';
    const diagnostic=issue?.seasonDiagnostic;
    const seasonDetails=diagnostic?`\nPrepared season: ${safeId(diagnostic.preparedYear)}\nEA reported season: ${safeId(diagnostic.reportedYear)}\nEA phase: ${safeId(diagnostic.stage)}\nEA week: ${safeId(diagnostic.week)}\nSeason check: ${safeId(diagnostic.reason)}`:'';
    return `League: ${safeId(context)}\nIssue: ${safeId(issue?.code)}\nStep: ${safeId(issue?.operation)}\nCollection: ${safeId(collection?.id)}\nStatus: ${safeId(collection?.status)}\nReference: ${safeId(issue?.referenceId)}${providerDetails}${seasonDetails}\nChecked: ${new Date().toISOString()}`;
  }

  function recoveryMarkup() {
    const issue = currentProblem();
    if (!issue) return '';
    return `<section class="ea-direct-recovery" role="${issue.severity === 'status' ? 'status' : 'alert'}"><h4>${esc(issue.title)}</h4><p>${esc(issue.message)}</p>${issue.steps?`<p><strong>What the commissioner should do:</strong></p><ol>${issue.steps.map(step=>`<li>${esc(step)}</li>`).join('')}</ol>`:''}<div class="ea-direct-actions">${issue.action ? `<button type="button" class="button button--primary" data-ea-action="${issue.action}" ${busy||loading||polling?'disabled':''}>${esc(issue.label)}</button>` : ''}<button type="button" class="button button--ghost" data-ea-action="copy-support">Copy Support Details</button></div><details><summary>Support details</summary><pre>${esc(supportDetails(issue))}</pre></details></section>`;
  }

  async function api(resource, method = 'GET', body, token = ensureContext()) {
    if (!token.slug || !stillCurrent(token)) throw new Error('Select the league before connecting Madden.');
    if (!HQ.api?.request) throw new Error('The connection service is not ready. Refresh FranchiseHQ and try again.');
    const controller = new AbortController();
    controllers.add(controller);
    try {
      const result = await HQ.api.request(`/api/leagues/${encodeURIComponent(token.slug)}/ea-direct/${resource}`, {
        method, body, signal: controller.signal, timeoutMs: 45000, retries: 0
      });
      if (!stillCurrent(token)) return null;
      return result;
    } finally {
      controllers.delete(controller);
    }
  }

  function loginHref(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && (url.hostname === 'ea.com' || url.hostname.endsWith('.ea.com'))
        ? url.href : null;
    } catch (_) { return null; }
  }

  function connectionState(payload) {
    const previous = state || {};
    const next = {
      configured: payload.configured ?? previous.configured,
      status: payload.status || previous.status || 'not-connected',
      connection: payload.connection === undefined ? previous.connection || null : payload.connection,
      setup: payload.setup === undefined ? previous.setup || null : payload.setup,
      loginUrl: payload.loginUrl === undefined ? previous.loginUrl || null : loginHref(payload.loginUrl),
      message: payload.message ? safeMessage(payload.message) : '',
      previewVerified: payload.previewVerified ?? false,
      weeklyReady: payload.weeklyReady ?? false
    };
    if (next.setup?.id !== previous.setup?.id) resetSelections();
    const personas = Array.isArray(next.setup?.personas) ? next.setup.personas : [];
    const leagues = Array.isArray(next.setup?.leagues) ? next.setup.leagues : [];
    if (!personas.some(item => personaId(item) === selectedPersonaId)) selectedPersonaId = '';
    if (!leagues.some(item => leagueId(item) === selectedLeagueId)) selectedLeagueId = '';
    return next;
  }

  async function refresh() {
    const token = ensureContext();
    if (!token.slug || loading || busy) return state;
    const revision = actionRevision;
    loading = true;
    rerender();
    try {
      const payload = await api('connection', 'GET', undefined, token);
      if (!payload || !stillCurrent(token) || revision !== actionRevision) return null;
      state = connectionState(payload);
      if (payload.latestSync?.id) {
        collection = {...(collection?.id===payload.latestSync.id?collection:{}), ...payload.latestSync};
        schedulePoll(token);
      } else if (state.status === 'connected') {
        const latest = await api('sync', 'GET', undefined, token);
        if (!stillCurrent(token) || revision !== actionRevision) return null;
        if (latest?.id || latest?.job?.id) {
          collection = {...(collection?.id === (latest.id || latest.job?.id) ? collection : {}), ...latest.job, ...latest};
          schedulePoll(token);
        }
      }
      errorMessage = ''; problem = null;
      monitorFailures = 0;
      await refreshCompletedExport(token);
      return state;
    } catch (error) {
      if (stillCurrent(token) && revision === actionRevision) setProblem(error, 'connection');
      return null;
    } finally {
      if (stillCurrent(token) && revision === actionRevision) { loading = false; loaded = true; rerender(); }
    }
  }

  const weeklyExportComplete = () => collection?.mode === 'weekly' && collection.readyToImport
    && ['complete', 'completed', 'ready'].includes(collection.status);

  async function refreshCompletedExport(token = ensureContext(), force = false) {
    const jobId = collection?.id;
    const revision = actionRevision;
    if (!stillCurrent(token) || !weeklyExportComplete() || !HQ.oneClickImport?.refreshWorkspace
      || refreshingExportId === jobId || (!force && refreshedExportId === jobId)
      || HQ.oneClickImport.diagnostics?.().busy) return;
    refreshingExportId = jobId;
    exportRefreshFailed = false;
    rerender();
    try {
      // Collection only prepares an export. Refresh its read-only import controls;
      // publishing still requires the commissioner's Import Latest Export action.
      await HQ.oneClickImport.refreshWorkspace();
      if (stillCurrent(token) && revision === actionRevision && collection?.id === jobId) refreshedExportId = jobId;
    } catch (_) {
      if (stillCurrent(token) && revision === actionRevision && collection?.id === jobId) exportRefreshFailed = true;
    } finally {
      if (stillCurrent(token) && revision === actionRevision && collection?.id === jobId) {
        refreshingExportId = null;
        rerender();
      }
    }
  }

  async function connectionAction(action, fields = {}) {
    const token = ensureContext();
    if (busy || !token.slug) return null;
    actionRevision += 1;
    if(action==='disconnect'||action==='begin'){
      if(pollTimer)clearTimeout(pollTimer);
      pollTimer=null;
      monitorFailures=0;
      collection=null;
      // Old reads must not consume time or reinstall a prior connection.
      controllers.forEach(controller=>controller.abort());
      controllers.clear();
      loading=false;
      polling=false;
    }
    busy = true;
    activeAction = action;
    errorMessage = ''; problem = null;
    notice = '';
    rerender();
    try {
      const payload = await api('connection', 'POST', {action, ...fields}, token);
      if (!payload || !stillCurrent(token)) return null;
      state = connectionState(payload);
      if (action === 'connect' || action === 'disconnect') {
        state.setup = null;
        state.loginUrl = null;
        collection = null;
        resetSelections();
      }
      if (action === 'disconnect') notice = 'EA account disconnected. Your imported league data remains available.';
      if (action === 'connect') notice = previewVerified()
        ? 'EA account connected. Your season schedule is ready; collect weekly stats.'
        : 'EA account connected. Import the season schedule.';
      return state;
    } catch (error) {
      if (stillCurrent(token)) setProblem(error, 'sign-in');
      return null;
    } finally {
      if (stillCurrent(token)) { busy = false; activeAction = ''; rerender(); }
    }
  }

  function schedulePoll(token, delay = 3000) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (!stillCurrent(token) || !collection?.id || terminalStatuses.has(collection.status)) return;
    pollTimer = setTimeout(() => pollCollection(token, true), delay);
  }

  function retryableMonitorError(error) {
    const status = Number(error.status || 0);
    const code = String(error.code || error.payload?.code || '');
    if (['REQUEST_CANCELLED', 'EA_RECONNECT_REQUIRED', 'CREDENTIAL_UNAVAILABLE'].includes(code)) return false;
    return status === 0 || [408, 425, 429].includes(status) || status >= 500;
  }

  async function pollCollection(token = ensureContext(), automatic = false) {
    if (!collection?.id || !stillCurrent(token) || polling) return null;
    if (!automatic) monitorFailures = 0;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    polling = true;
    const revision = actionRevision;
    const jobId = collection.id;
    try {
      const payload = await api(`sync?id=${encodeURIComponent(jobId)}`, 'GET', undefined, token);
      if (!payload || !stillCurrent(token) || revision !== actionRevision || collection?.id !== jobId) return null;
      collection = {...collection, ...payload.job, ...payload};
      errorMessage = ''; problem = null;
      monitorFailures = 0;
      if (terminalStatuses.has(collection.status)) {
        if (collection.status === 'failed') errorMessage = safeMessage(collection.message || 'EA could not finish this collection. Review the available data and try again.');
        else if (collection.mode === 'preview' && !['failed', 'cancelled'].includes(collection.status)) {
          notice = 'Preview collected. Review the coverage below before starting a league sync.';
        }
        await refresh();
        if (stillCurrent(token) && collection?.mode === 'yearly') await HQ.leagueExportUrl?.refresh?.();
        if (stillCurrent(token) && collection?.mode === 'yearly' && collection.importWorkflowId){
          await HQ.oneClickImport?.runImport?.({workflowId:collection.importWorkflowId});
        }
      } else schedulePoll(token);
      rerender();
      return collection;
    } catch (error) {
      if (stillCurrent(token) && revision === actionRevision && collection?.id === jobId) {
        setProblem(error, 'monitor');
        const delay = monitorRetryDelays[monitorFailures];
        if (!terminalStatuses.has(collection.status) && retryableMonitorError(error) && delay) {
          monitorFailures += 1;
          problem = {...problem, title: 'Checking collection progress', severity: 'status',
            message: 'FHQ could not read the latest progress. The collection may still be running. This page will check again automatically; you do not need to start another export.'};
          schedulePoll(token, delay);
        }
        rerender();
      }
      return null;
    } finally {
      if (stillCurrent(token) && revision === actionRevision) { polling = false; rerender(); }
    }
  }

  async function collect(mode, setup = {}) {
    if (!['preview', 'weekly', 'yearly'].includes(mode)) return null;
    const token = ensureContext();
    if (busy || problem?.checkRequired || state?.status !== 'connected' || (collection && !terminalStatuses.has(collection.status))) return null;
    if (mode === 'weekly' && !previewVerified()) return null;
    busy = true;
    actionRevision += 1;
    errorMessage = ''; problem = null;
    notice = '';
    rerender();
    try {
      const payload = await api('sync', 'POST', {mode, ...setup}, token);
      if (!payload || !stillCurrent(token)) return null;
      collection = {...payload.job, ...payload, mode: payload.mode || payload.job?.mode || mode};
      monitorFailures = 0;
      if (terminalStatuses.has(collection.status)) await refresh();
      else schedulePoll(token);
      return collection;
    } catch (error) {
      if (stillCurrent(token)) setProblem(error, 'start');
      return null;
    } finally {
      if (stillCurrent(token)) { busy = false; activeAction = ''; await refreshCompletedExport(token); rerender(); }
    }
  }

  function coverageMarkup(coverage) {
    if (!coverage || typeof coverage !== 'object') return '';
    const labels = {leagueInfo: 'League info', teams: 'Teams', rosters: 'Rosters', freeAgents: 'Free Agents', schedules: 'Schedules', statistics: 'Weekly stats', weeks: 'Weeks collected'};
    const rows = Object.entries(labels).filter(([key]) => coverage[key] !== undefined).map(([key, label]) => {
      const value = coverage[key];
      let summary = value;
      if (Array.isArray(value)) summary = value.map(item => typeof item === 'object' ? item.label || item.week || 'Available' : item).join(', ');
      else if (value && typeof value === 'object') {
        const status = value.status || (value.available === false ? 'Unavailable' : value.available === true ? 'Available' : 'Unknown');
        summary = `${status}${value.count !== undefined && value.count !== null ? ` · ${value.count}` : ''}${value.message ? ` · ${safeMessage(value.message)}` : ''}`;
      } else if (typeof value === 'boolean') summary = value ? 'Available' : 'Unavailable';
      else if (value === null) summary = 'Unknown';
      return `<div><dt>${label}</dt><dd>${esc(summary)}</dd></div>`;
    });
    return rows.length ? `<dl class="ea-direct-coverage">${rows.join('')}</dl>` : '';
  }

  function collectionMarkup() {
    if (!collection) return '';
    const finished = terminalStatuses.has(collection.status);
    if (finished && collection.mode === 'yearly' && collection.importWorkflowId && !collection.code) return '<p class="ea-direct-export-complete" role="status">All 18 regular-season weeks collected. Automatic import progress appears below. Preseason games are excluded.</p>';
    if (weeklyExportComplete()) return '';
    const progress = Number(collection.progress?.percent ?? collection.progress);
    const percent = Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : null;
    const title = collection.mode === 'preview' ? 'Connection preview' : collection.mode === 'yearly' ? 'Yearly schedule collection' : 'League data collection';
    return `<section class="ea-direct-collection" aria-label="EA collection status"><div class="ea-direct-collection__heading"><strong>${title}</strong><span>${esc(collection.status || 'Starting')}</span></div><p role="status">${esc(collection.code ? 'See the recovery action above.' : collection.message ? safeMessage(collection.message) : collection.step || (finished ? 'Collection finished.' : 'Collecting data from EA…'))}</p>${!finished && percent !== null ? `<progress max="100" value="${percent}" aria-label="EA collection progress">${percent}%</progress>` : ''}${coverageMarkup(collection.coverage)}<div class="ea-direct-actions">${!finished ? '<button class="button button--ghost" type="button" data-ea-action="check-collection">Check Collection</button>' : ''}${collection.readyToImport && collection.mode !== 'preview' ? '<span>Export complete. Use Refresh below, then Import Latest Export.</span>' : ''}</div></section>`;
  }

  function collectionBadge(issue) {
    if (issue && issue.severity!=='status') {
      return '<details class="hq-status-pop"><summary aria-label="Export error details">Error</summary><div>'+recoveryMarkup()+'</div></details>';
    }
    if (weeklyExportComplete()) {
      const timestamp=collection.completedAt;
      const time=timestamp&&Number.isFinite(Date.parse(timestamp))?' - <time datetime="'+esc(timestamp)+'">'+esc(date(timestamp))+'</time>':'';
      return '<span class="hq-status" role="status" aria-label="EA export complete">Complete'+time+'</span>';
    }
    if (collection?.status==='cancelled') return '<span class="hq-status" role="status">Cancelled</span>';
    if (issue?.severity==='status'||(collection&&!terminalStatuses.has(collection.status))) return '<span class="hq-status" role="status">Collecting…</span>';
    return '';
  }

  function setupMarkup() {
    const setup = state?.setup;
    const disabled = busy ? 'disabled' : '';
    const personas = Array.isArray(setup?.personas) ? setup.personas : [];
    const leagues = Array.isArray(setup?.leagues) ? setup.leagues : [];
    const restart = `<button class="text-button" type="button" data-ea-action="begin" ${disabled}>Restart EA sign-in</button>`;
    if (state?.status === 'choosing-profile') return `<form data-ea-form="persona" class="ea-direct-form"><label class="field"><span>Madden profile</span><select name="personaId" required ${disabled}><option value="">Choose your profile</option>${personas.map(item => `<option value="${esc(personaId(item))}"${personaId(item) === selectedPersonaId ? ' selected' : ''}>${esc(item.name || item.personaName || item.displayName || 'Madden profile')}${item.platform ? ` · ${esc(item.platform)}` : ''}</option>`).join('')}</select></label><button type="submit" class="button button--primary" ${disabled}>Find Franchises</button></form>${restart}`;
    if (state?.status === 'choosing-franchise' || leagues.length) return `<form data-ea-form="franchise" class="ea-direct-form"><label class="field"><span>Madden franchise for this league</span><select name="externalLeagueId" required ${disabled}><option value="">Choose the franchise</option>${leagues.map(item => `<option value="${esc(leagueId(item))}"${leagueId(item) === selectedLeagueId ? ' selected' : ''}>${esc(item.name || item.leagueName || 'Madden franchise')}${item.season ? ` · ${esc(item.season)}` : ''}</option>`).join('')}</select></label><button type="submit" class="button button--primary" ${disabled}>Connect Franchise</button></form>${restart}`;
    const href = loginHref(state?.loginUrl);
    if (setup?.id && href) return `<div class="ea-direct-signin"><ol><li><a class="button button--primary" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Sign in on EA</a><span>Enter your EA password only on EA’s website.</span></li><li>After sign-in, EA opens a localhost address. The page may say it cannot connect. Copy the full address from that tab and paste it below.</li></ol><form data-ea-form="exchange" class="ea-direct-form"><label class="field"><span>EA return address</span><input type="text" name="redirectUrl" required autocomplete="off" spellcheck="false" placeholder="Paste the full localhost address" ${disabled}><small>This address contains a one-time sign-in code. Do not share it.</small></label><button type="submit" class="button button--primary" ${disabled}>Continue Connection</button></form>${restart}</div>`;
    return `<div class="ea-direct-actions"><button class="button button--primary" type="button" data-ea-action="begin" ${disabled}>${state?.status === 'reconnect-required' ? 'Reconnect EA Account' : 'Connect EA Account'}</button><p>Sign in with the EA account that has access to your Madden franchise.</p></div>`;
  }

  function renderPanel() {
    const token = ensureContext();
    if (!loaded && !loading && token.slug) setTimeout(() => { if (stillCurrent(token) && !loaded) refresh(); }, 0);
    const connected = state?.status === 'connected';
    const activeCollection = Boolean(problem?.checkRequired || collection && !terminalStatuses.has(collection.status));
    const disabled = busy || activeCollection ? 'disabled' : '';
    const verified = previewVerified();
    const statusLabel = loading ? 'Checking connection' : connected ? 'Connected' : state?.status === 'reconnect-required' ? 'Reconnect needed' : state?.configured === false ? 'Setup required' : 'Not connected';
    const exportService = HQ.leagueExportUrl;
    const exportInfo = exportService?.diagnostics?.() || {};
    const exportState = exportInfo.state?.leagueSlug === token.slug ? exportInfo.state : null;
    const annual = exportState?.yearlyScheduleImport;
    const complete = annual?.status === 'completed';
    const prepared = exportState?.preparedSeason;
    const connectionMarkup = selectedPath === 'companion' ? ''
      : loading && !state ? '<p role="status">Checking EA connection…</p>'
      : state?.configured === false ? '<p>EA Direct is unavailable. Choose Companion App.</p>'
      : connected ? `<details class="ea-direct-settings" ${settingsOpen?'open':''}><summary>Connection settings</summary><small>${esc(state.connection?.personaName||'')} · Last collected: ${esc(date(state.connection?.lastSyncedAt))}</small><div class="ea-direct-actions"><button class="button button--ghost" data-ea-collect="preview" ${disabled}>Test Connection</button><button class="button button--ghost" data-ea-action="refresh" ${disabled}>Refresh Connection</button><button class="button button--ghost" data-ea-action="begin" ${busy?'disabled':''}>Reconnect EA Account</button></div></details>`
      : setupMarkup();
    const schedule = selectedPath === 'companion' ? exportService?.renderWorkflowScheduleControls?.() || '<p>Loading schedule…</p>'
      : `${complete ? '<span class="pill pill--success">18 weeks · 272 games · Complete</span>' : ''}${!prepared && connected && exportState ? '<form data-ea-form="season" class="ea-direct-form"><label class="field"><span>Madden franchise season number</span><input name="sourceSeasonId" value="'+esc(seasonDraft)+'" required pattern="[A-Za-z0-9._:-]{1,80}" placeholder="Exact season number in Madden"><small>One-time confirmation for this franchise.</small></label><button type="submit" class="button button--primary" '+disabled+'>Confirm &amp; Import Season Schedule</button></form>' : '<button class="button button--secondary" data-ea-collect="yearly" '+(!connected||busy||loading||activeCollection||!exportState?'disabled':'')+'>'+(complete?'Update Season Schedule':'Import Season Schedule')+'</button>'}`;
    const weekly = selectedPath === 'companion'
      ? `<button class="button button--primary" data-copy-permanent-export-url ${!exportState?.endpoint?.exportUrl||exportInfo.busy?'disabled':''}>${exportInfo.copied?'URL Copied':'Copy URL'}</button><small>In Companion, export League Info, Rosters, and your selected weeks. Then select Refresh to check the export.</small>`
      : `<button class="button button--primary" data-ea-collect="weekly" ${!connected||!verified||busy||loading||activeCollection?'disabled':''}>Collect League Data</button>`;
    const ea=selectedPath==='ea-direct';
    const issue=ea?currentProblem():null;
    const details=ea&&weeklyExportComplete()
      ? `<p>${Number.isFinite(collection.coverage?.collectedDatasets)?esc(collection.coverage.collectedDatasets)+' datasets collected.':''}</p>${coverageMarkup(collection.coverage)}<button class="text-button" data-ea-action="continue-import">Continue to Import</button>`:'';
    const scheduleRequired=ea?connected&&!verified:!complete;
    const updateState=ea?(activeCollection?'Collection in progress':weeklyExportComplete()&&!issue?'Export collected':connected&&verified?'Ready to collect':'Awaiting setup'):'Companion export';
    return `<section class="ea-direct-card hq-export" data-ea-direct-panel aria-label="Export method">
      <div class="ea-direct-paths" role="group" aria-label="Madden connection method"><button type="button" data-ea-path="ea-direct" aria-pressed="${ea}">EA Direct</button><button type="button" data-ea-path="companion" aria-pressed="${!ea}">Companion App</button></div>
      <div class="ea-direct-content" aria-busy="${busy||loading}">
      <dl class="hq-facts"><div><dt>${ea?'EA account':'Export method'}</dt><dd>${ea?esc(statusLabel+(connected&&state.connection?.leagueName?' · '+state.connection.leagueName:'')):'Companion App'}</dd></div>
      <div><dt>League update</dt><dd>${esc(updateState)}</dd></div></dl>
      ${!connected?connectionMarkup:''}
      <div class="madden-step-actions hq-collect">${weekly}${ea?collectionBadge(issue):''}
      ${ea&&connected?`<button class="button button--secondary" data-ea-action="disconnect" ${busy?'disabled':''}>${activeAction==='disconnect'?'Disconnecting…':'Disconnect EA Account'}</button>`:''}</div>
      ${ea&&exportRefreshFailed&&weeklyExportComplete()?'<p role="status">Your export is saved. <button class="text-button" data-ea-action="continue-import">Refresh import readiness</button></p>':''}
      ${issue?.severity==='status'?recoveryMarkup():''}
      ${ea&&!terminalStatuses.has(collection?.status)?collectionMarkup():!ea?exportService?.renderNotices?.()||'':''}
      <details class="hq-export-settings" ${scheduleRequired?'open':''}><summary>Export settings &amp; details</summary>${connected?connectionMarkup:''}
      <details class="hq-schedule-details" ${scheduleRequired||scheduleOpen?'open':''}><summary>Season schedule${complete?' · Complete':''}</summary><div class="madden-step-actions">${schedule}</div></details>
      ${details}${ea&&collection&&collection.mode!=='weekly'&&terminalStatuses.has(collection.status)?collectionMarkup():''}</details>
      ${notice?`<p class="ea-direct-notice" role="status">${esc(notice)}</p>`:''}</div></section>`;
  }

  function rerender() {
    if(pointerHeld){renderPending=true;return;}
    renderPending=false;
    document.querySelectorAll('[data-ea-direct-panel]').forEach(node => {
      const details = node.querySelector?.('.ea-direct-settings');
      if (details) settingsOpen = details.open;
      const settingsExpanded=node.querySelector?.('.hq-export-settings')?.open;
      const errorExpanded=node.querySelector?.('.hq-status-pop')?.open;
      const scheduleDetails=node.querySelector?.('.hq-schedule-details');
      if(scheduleDetails)scheduleOpen=scheduleDetails.open;
      // Background export notifications must not replace a button between
      // pointer-down and click, or destroy the address being pasted into a form.
      const input = node.querySelector?.('[name="redirectUrl"]');
      const address = input?.value || '';
      const focused = document.activeElement;
      const name = node.contains?.(focused) ? focused?.name : null;
      const start = focused?.selectionStart;
      const end = focused?.selectionEnd;
      node.outerHTML = renderPanel();
      const replacement = document.querySelector?.('[data-ea-direct-panel]');
      const nextSettings=replacement?.querySelector?.('.hq-export-settings');
      if(nextSettings&&settingsExpanded)nextSettings.open=true;
      const nextError=replacement?.querySelector?.('.hq-status-pop');
      if(nextError&&errorExpanded)nextError.open=true;
      const nextDetails = replacement?.querySelector?.('.ea-direct-settings');
      if (nextDetails) nextDetails.open = settingsOpen;
      const nextInput = replacement?.querySelector?.('[name="redirectUrl"]');
      if (nextInput) nextInput.value = address;
      if (name && ['redirectUrl', 'sourceSeasonId', 'personaId', 'externalLeagueId'].includes(name)) {
        const next = replacement?.querySelector?.(`[name="${name}"]`);
        next?.focus?.({preventScroll: true});
        if (typeof start === 'number') next?.setSelectionRange?.(start, end);
      }
    });
  }

  document.addEventListener('toggle',event=>{
    if(event.target.matches?.('.ea-direct-settings'))settingsOpen=event.target.open;
  },true);
  document.addEventListener('pointerdown',event=>{
    if(event.target.closest?.('[data-ea-direct-panel]'))pointerHeld=true;
  },true);
  const finishPointer=()=>{
    pointerHeld=false;
    // Let the browser dispatch click against the original node first.
    setTimeout(()=>{if(renderPending)rerender();},0);
  };
  document.addEventListener('pointerup',finishPointer,true);
  document.addEventListener('pointercancel',finishPointer,true);

  document.addEventListener('click', event => {
    const panel = event.target.closest('[data-ea-direct-panel]');
    if (!panel) return;
    const path = event.target.closest('[data-ea-path]');
    if (path) { selectedPath = path.dataset.eaPath === 'companion' ? 'companion' : 'ea-direct'; rerender(); return; }
    const collectButton = event.target.closest('[data-ea-collect]');
    if (collectButton && !collectButton.disabled) { collect(collectButton.dataset.eaCollect); return; }
    const button = event.target.closest('[data-ea-action]');
    if (!button || button.disabled) return;
    event.preventDefault?.();
    const action = button.dataset.eaAction;
    if (action === 'begin') connectionAction('begin');
    if (action === 'disconnect') connectionAction('disconnect');
    if (action === 'refresh') refresh();
    if (action === 'check-collection') pollCollection();
    if (action === 'sign-in') HQ.auth?.login?.();
    if (action === 'retry-collection') collect(collection?.mode || 'weekly');
    if (action === 'schedule') {
      const details = panel.querySelector?.('.hq-schedule-details');
      if (details) { const settings=details.closest?.('.hq-export-settings'); if(settings)settings.open=true; details.open=true; }
      panel.querySelector?.('[data-ea-collect="yearly"], [name="sourceSeasonId"]')?.focus?.();
    }
    if (action === 'archive') document.querySelector?.('[data-game-year-archive-panel]')?.scrollIntoView?.({block:'center'});
    if (action === 'import-status') {
      HQ.oneClickImport?.refreshWorkspace?.().catch(()=>{});
      document.querySelector?.('[data-compact-import-panel]')?.scrollIntoView?.({block:'start'});
    }
    if (action === 'continue-import') {
      const token = ensureContext();
      refreshCompletedExport(token, true).then(() => {
        if (stillCurrent(token)) document.querySelector?.('[data-compact-import-panel]')?.scrollIntoView?.({block:'start'});
      });
    }
    if (action === 'copy-support') {
      const token = ensureContext();
      Promise.resolve().then(()=>window.navigator.clipboard.writeText(supportDetails())).then(()=>{
        if(stillCurrent(token)){notice='Support details copied.';rerender();}
      }).catch(()=>{if(stillCurrent(token)){notice='Open Support details below and copy the text.';rerender();}});
    }
  });

  document.addEventListener('submit', event => {
    const form = event.target.closest('[data-ea-form]');
    if (!form) return;
    event.preventDefault();
    if (busy) return;
    if (form.dataset.eaForm === 'season') {
      if (!form.reportValidity()) return;
      collect('yearly', {sourceSeasonId: String(form.querySelector('[name="sourceSeasonId"]')?.value || '').trim(), confirmSeason: true});
      return;
    }
    const setupId = state?.setup?.id;
    if (!setupId) return;
    if (form.dataset.eaForm === 'exchange') {
      const input = form.querySelector('[name="redirectUrl"]');
      const redirectUrl = String(input?.value || '').trim();
      if (input) input.value = '';
      if (redirectUrl) connectionAction('exchange', {setupId, redirectUrl});
    }
    if (form.dataset.eaForm === 'persona') {
      const personaId = form.querySelector('[name="personaId"]')?.value;
      if (personaId) { selectedPersonaId = personaId; connectionAction('select-persona', {setupId, personaId}); }
    }
    if (form.dataset.eaForm === 'franchise') {
      const externalLeagueId = form.querySelector('[name="externalLeagueId"]')?.value;
      if (externalLeagueId) { selectedLeagueId = externalLeagueId; connectionAction('connect', {setupId, externalLeagueId}); }
    }
  });

  document.addEventListener('input', event => {
    if (event.target.closest('[data-ea-form="season"]')) seasonDraft = String(event.target.value || '');
  });

  document.addEventListener('change', event => {
    const form = event.target.closest('[data-ea-form]');
    if (!form || busy) return;
    if (form.dataset.eaForm === 'persona') {
      selectedPersonaId = String(event.target.value || '');
      selectedLeagueId = '';
    }
    if (form.dataset.eaForm === 'franchise') selectedLeagueId = String(event.target.value || '');
  });

  window.addEventListener('franchisehq:permanent-export-updated', () => {
    const panel = document.querySelector?.('[data-ea-direct-panel]');
    if (panel?.querySelector?.('.ea-direct-settings[open], [data-ea-form]')) return;
    rerender();
  });
  window.addEventListener('franchisehq:league-tenant-changed', () => { resetContext(); rerender(); });
  window.addEventListener('franchisehq:auth-changed', () => {
    const next = currentAuthScope();
    if (next && next === authScope) return;
    resetContext(); rerender();
  });
  if (!HQ?.defineModuleService) throw new Error('platform/core.js must load before ea-direct.js.');
  HQ.defineModuleService('platform', 'eaDirect', {renderPanel, refresh, collect, pollCollection}, {replace: true, alias: 'eaDirect'});
  HQ.manifest?.register?.({scope: 'module', module: 'platform', id: 'ea-direct', service: 'eaDirect', script: 'league-engine/ea-direct.js', version: VERSION, dependencies: ['auth', 'leagueTenant'], capabilities: ['commissioner-operated-ea-connection', 'private-collection-preview', 'tenant-scoped-ea-sync']});
})();
