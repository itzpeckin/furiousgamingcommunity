import { createEaClient, EaClientError } from './ea-client.js';
import { connectionScope, openEa, sealEa, safeEaError } from './ea-direct.js';

const leadMs = 5 * 60 * 1000;
const dueAt = token => new Date(Date.now() + Math.max(60000,
  Math.min(4 * 60 * 60 * 1000, Date.parse(token.expiresAt) - Date.now() - leadMs))).toISOString();

// Both the collector and the scheduled maintenance path use this lease. A
// disconnect/replacement or a newer credential always wins over an in-flight call.
export async function renewEaConnection(env, db, connection, { client = createEaClient(env) } = {}) {
  const lease = crypto.randomUUID();
  const claimed = await db.prepare(`UPDATE ea_direct_connections SET renewal_lease=?,renewal_until=datetime('now','+2 minutes')
    WHERE id=? AND league_id=? AND status='connected' AND credential_cipher=?
      AND (renewal_until IS NULL OR julianday(renewal_until)<julianday('now'))`)
    .bind(lease,connection.id,connection.league_id,connection.credential_cipher).run();
  if (!Number(claimed.meta?.changes)) throw new EaClientError('EA_RENEWAL_BUSY',
    'Your EA connection is being renewed. Collection will retry automatically.', {status:429,retryable:true});
  try {
    let token = await openEa(env,connectionScope(connection),connection.credential_cipher);
    const expiry = Date.parse(token.expiresAt);
    const renewed = !Number.isFinite(expiry) || expiry - Date.now() <= leadMs;
    if (renewed) token = await client.refresh(token);
    const updated = await db.prepare(`UPDATE ea_direct_connections SET credential_cipher=?,next_renewal_at=?,
      renewal_error_code=NULL,renewal_lease=NULL,renewal_until=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND league_id=? AND status='connected' AND credential_cipher=? AND renewal_lease=?`)
      .bind(renewed?await sealEa(env,connectionScope(connection),token):connection.credential_cipher,
        dueAt(token),connection.id,connection.league_id,connection.credential_cipher,lease).run();
    if (!Number(updated.meta?.changes)) throw new EaClientError('EA_RECONNECT_REQUIRED',
      'The EA connection changed. Check its current status before collecting.', {status:409});
    return {token,renewed};
  } catch (error) {
    const safe = safeEaError(error);
    const reconnect = ['EA_RECONNECT_REQUIRED','CREDENTIAL_UNAVAILABLE'].includes(safe.code);
    await db.prepare(`UPDATE ea_direct_connections SET status=CASE WHEN ? THEN 'reconnect-required' ELSE status END,
      renewal_error_code=?,next_renewal_at=datetime('now','+5 minutes'),renewal_lease=NULL,renewal_until=NULL,
      updated_at=CURRENT_TIMESTAMP WHERE id=? AND league_id=? AND status='connected' AND renewal_lease=?`)
      .bind(reconnect?1:0,safe.code,connection.id,connection.league_id,lease).run();
    throw error;
  }
}

export async function maintainEaConnections(env, db) {
  if (!env.EA_CLIENT_SECRET || !env.EA_CREDENTIAL_KEY || !db) return {status:'disabled'};
  const connection = await db.prepare(`SELECT c.* FROM ea_direct_connections c
    JOIN leagues l ON l.id=c.league_id AND l.tenant_status='enabled'
    WHERE c.status='connected' AND (c.next_renewal_at IS NULL OR julianday(c.next_renewal_at)<=julianday('now'))
      AND (c.renewal_until IS NULL OR julianday(c.renewal_until)<julianday('now'))
      AND EXISTS(SELECT 1 FROM league_memberships m WHERE m.league_id=c.league_id AND m.user_id=c.connected_by AND m.active=1 AND m.role='commissioner')
      AND NOT EXISTS(SELECT 1 FROM ea_direct_collection_jobs j WHERE j.connection_id=c.id AND j.status IN ('queued','running') AND julianday(j.expires_at)>julianday('now'))
    ORDER BY c.next_renewal_at,c.created_at LIMIT 1`).first();
  if (!connection) return {status:'idle'};
  try {
    const {renewed} = await renewEaConnection(env,db,connection);
    return {status:renewed?'renewed':'scheduled'};
  } catch (error) {
    const safe = safeEaError(error);
    const result = {status:safe.code==='EA_RECONNECT_REQUIRED'?'reconnect-required':'deferred',code:safe.code,
      ...(safe.diagnostic?{diagnostic:safe.diagnostic}:{})};
    console.warn(JSON.stringify({event:'ea-connection-maintenance',...result}));
    return result;
  }
}
