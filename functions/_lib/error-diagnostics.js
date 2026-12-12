// Reconstruct only categories/statuses and source locations. Never log raw
// messages, query text/values, request bodies, identifiers or upstream URLs.
export function safeErrorDiagnostic(error) {
  const message=String(error?.message||'');
  const category=/D1_ERROR|SQLITE|database/i.test(message)?'database'
    :Number(error?.status)===429?'rate-limit'
    :/timeout|timed out/i.test(message)||error?.name==='TimeoutError'?'timeout'
    :error?.recoverySource==='discord'?'discord':'application';
  const diagnostic={category};
  if(Number.isInteger(error?.status)&&error.status>=400&&error.status<=599)diagnostic.upstreamStatus=error.status;
  if(Number.isInteger(error?.discordCode)&&error.discordCode>=0)diagnostic.providerCode=error.discordCode;
  if(['in-flight','global','bucket','checkpoint','global-admission'].includes(error?.rateLimitScope))diagnostic.waitReason=error.rateLimitScope;
  if(category==='database')diagnostic.databaseReason=/no such table|no such column/i.test(message)?'schema'
    :/busy|locked|overloaded/i.test(message)?'busy':/constraint/i.test(message)?'constraint':'request';
  const frame=String(error?.stack||'').match(/(?:functions|workers)\/[A-Za-z0-9_./\[\]-]+\.js:\d+:\d+/)?.[0];
  if(frame)diagnostic.source=frame;
  return diagnostic;
}
