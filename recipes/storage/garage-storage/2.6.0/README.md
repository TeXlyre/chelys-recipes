# Garage storage 2.6.0

This recipe extends `texlyre-storage/1` with optional managed native namespaces
and durable single-namespace publication journals. It does not interpret data
formats, schemas or encrypted manifests. The Chelys runtime is unchanged.

## Deployment

Build/publish this recipe image before selecting 2.6.0 in Chelys. Back up the
existing Garage volume and retain the same credentials/prefix secret. Stop the
old container before starting the new one with its existing volume. Never run
an older recipe or a direct S3 writer concurrently against the same managed namespaces;
downgrading loses enforcement. A nonblocking `flock` on the state volume rejects
a second cooperating bridge writer; distributed multi-host S3 locking is not
implemented. Do not run multiple independent bridges against the same bucket.

Existing ordinary TeXlyre/Laboritorium operations remain supported. Existing
native datasets created without a managed policy remain readable but are
read-only in the updated Laboritorium client. Export/re-publish into a fresh
managed namespace to enable editing; do not adopt an existing namespace or
silently reinterpret its old policy. The source repository does not include a
published image or modify a running service.

Garage 2.6.0 drops Fjall; the recipe uses SQLite, so no Fjall conversion is needed for recipe-created volumes. Stop the service and back up the entire volume before opening it with 2.6.0; rollback by restoring the backup, not by opening an upgraded volume in an older engine. The built-in Garage admin UI remains bound to loopback inside the container.

## Guarantees and limits

- `nativePolicy: 1` negotiation; registration requires a 256-bit capability
  token; the server stores a hash. Read-only namespaces permit the initial
  publication, then reject mutation even if the caller uses legacy operations.
  This is dataset-scoped write authorization, not a per-user revocable ACL.
- Managed ciphertext is first-write-wins. Revision IDs are immutable, including
  legacy revisions. Legacy arbitrary object IDs retain overwrite semantics for
  compatibility. Clients verify deduplication before relying on reused bytes.
- One transaction per namespace, bound to expected HEAD. Ledger entries are
  persisted before new objects; a candidate revision is recorded before HEAD.
  Aborts and lazy recovery after 24 hours clean only newly created keys when
  HEAD still equals the base. If HEAD equals the candidate, cleanup retains the
  objects. Other HEAD states fail closed. Recovery requires an authorized request;
  there is no global background scanner. Unpublished namespace abort uses a
  permanent tombstone to stop late writes.
- Historical object reclamation, legacy orphan collection, physical erasure of
  published managed namespaces, per-user revocation, multi-host coordination and
  atomic commits spanning dataset HEAD and the project catalogue are not provided.
  The Laboritorium client has a local publication intent to reconcile the latter.
- Operational assumptions: one cooperating service on its persistent volume,
  successful S3 object operations, trusted host and encrypted/authorized Chelys
  transport. No guarantee of protection against direct S3/host access.

Tests: `node --test storage-core.test.cjs entrypoint.test.cjs`. Also run the
Laboritorium cross-repository test with `GARAGE_RECIPE_SOURCE` pointing to this
recipe's `storage-core.cjs`. Live Docker/S3/restart tests remain mandatory.
