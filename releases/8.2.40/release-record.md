# FranchiseHQ 8.2.40 — connection renewal and failure recovery

## Scope

EA connections previously renewed only during collection. Production history shows repeated renewal rejection after idle gaps, with four identical attempts per collection and misleading temporary-error guidance. Renew due credentials through the existing authenticated scheduled maintenance endpoint, serialize renewal with collection using a two-minute database lease, and retain rotated credentials only if the connection has not changed. Maintenance skips disabled tenants, revoked commissioners, and active collections. It does not collect or publish league data.

Stop permanent provider failures immediately; mark rejected renewal credentials for reconnection. Keep transient failures retryable and distinguish application configuration from account problems. Preserve allowlisted failed-step, HTTP status, provider code, and collection reference in commissioner support details. Remove blanket disconnect guidance for unrelated errors.

## Added during delivery

Cache the optional Discord application-capability read for five minutes and prevent its throttling from aborting scanner processing. Add sanitized error categories and source locations to server telemetry; correct the stale release header. Add migration 57 with renewal scheduling and lease columns only.

## Known inherited blockers

An EA grant already rejected by EA requires one fresh sign-in. Scheduled renewal reduces idle expiry but cannot prevent EA revocation or provider outages. Production collection acceptance requires commissioner authentication, which is unavailable in the current browser. No import or activation is performed as part of this release.

## Validation evidence

Targeted behavior tests cover credential rotation, duplicate renewal exclusion, disconnect races, skipped active collections/revoked members, temporary backoff, permanent failure termination, workflow retry policy, safe diagnostics, and scanner metadata failure isolation. Full strict quality gate and hosted checks are recorded in validation-evidence.json.

## Deployment status

Owner authorized merge and production deployment. Candidate validation and isolated preview precede migration 57 in production and main publication. The import worker follows the existing Git-connected build.

## Rollback

Rollback baseline: d35666843b71139bb8abb5e02917b8039e512cb9, tagged rollback-pre-8.2.40. Roll Pages and import-worker code back together if needed. Keep additive migration 57 and saved current credentials; never restore the database merely to undo code. Pre-migration recovery bookmarks were captured privately. Preserve the currently active league snapshot.
