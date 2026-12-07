// recipes/storage/garage-storage/2.6.0/storage-core.test.cjs
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { StorageCore } = require('./storage-core.cjs');

class MemoryStore {
  constructor() { this.objects = new Map(); }
  async get(key) { return this.objects.get(key) ?? null; }
  async put(key, value) { this.objects.set(key, Buffer.from(value)); }
  async getStream(key) {
    const value = await this.get(key);
    return value === null ? null : { body: [value], size: value.length };
  }
  async putStream(key, body) {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    this.objects.set(key, Buffer.concat(chunks));
  }
  async *listKeys(prefix) {
    for (const key of [...this.objects.keys()].filter((key) => key.startsWith(prefix))) yield key;
  }
  async listProjectPrefixes() {
    return [...new Set([...this.objects.keys()]
      .filter((key) => key.startsWith('vault/'))
      .map((key) => key.split('/'))
      .filter((parts) => parts.length > 2)
      .map((parts) => `vault/${parts[1]}/`))];
  }
  async copy(source, destination) {
    const bytes = await this.get(source);
    assert(bytes !== null);
    await this.put(destination, bytes);
  }
  async delete(key) { this.objects.delete(key); }
  async exists(key) { return this.objects.has(key); }
  async deletePrefix(prefix) {
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) this.objects.delete(key);
    }
  }
}

const prefixSecret = '1'.repeat(64);
const deleteToken = '2'.repeat(64);
const make = () => {
  const store = new MemoryStore();
  return { store, core: new StorageCore(store, { prefixSecret }) };
};

test('project keys never contain the raw storage or Yjs identifier', async () => {
  const { core, store } = make();
  await core.putObject('yjsRoom123', 'asset', Buffer.from('ciphertext'));
  const prefix = core.projectPrefix('yjsRoom123');
  assert.match(prefix, /^vault\/h-[a-f0-9]{64}$/);
  assert(!prefix.includes('yjsRoom123'));
  assert.equal((await core.getObject('yjsRoom123', 'asset')).toString(), 'ciphertext');
  assert([...store.objects.keys()].every((key) => !key.includes('yjsRoom123')));
});

test('migration moves legacy object keys before serving, without losing revisions', async () => {
  const { core, store } = make();
  await store.put('vault/yjsRoom123/HEAD', Buffer.from('rev1'));
  await store.put('vault/yjsRoom123/revisions/rev1', Buffer.from('encrypted revision'));
  await store.put('vault/yjsRoom123/objects/object1', Buffer.from('encrypted object'));
  await core.migrateLegacyPrefixes();
  await core.migrateLegacyPrefixes();
  assert.equal(await core.getHead('yjsRoom123'), 'rev1');
  assert.equal((await core.getRevision('yjsRoom123', 'rev1')).toString(), 'encrypted revision');
  assert.equal((await core.getObject('yjsRoom123', 'object1')).toString(), 'encrypted object');
  assert([...store.objects.keys()].every((key) => !key.includes('yjsRoom123')));
});

test('deletion requires project owner proof, not knowledge of a shared project ID', async () => {
  const { core } = make();
  const projectId = 'room123';
  const nonce = '3'.repeat(64);
  assert.equal(await core.verifyDeletionProof(projectId, nonce, '4'.repeat(64)), false);
  await core.registerOwner(projectId, deleteToken);
  const proof = createHmac('sha256', Buffer.from(deleteToken, 'hex'))
    .update(`${projectId}:${nonce}`).digest('hex');
  assert.equal(await core.verifyDeletionProof(projectId, nonce, proof), true);
  assert.equal(await core.verifyDeletionProof('room456', nonce, proof), false);
  assert.equal(await core.verifyDeletionProof(projectId, nonce, '4'.repeat(64)), false);
  await assert.rejects(core.registerOwner(projectId, '5'.repeat(64)), { code: 'forbidden' });
  await core.registerOwner(projectId, deleteToken);
});

test('peers cannot claim ownership of pre-existing projects with no registration', async () => {
  const { core } = make();
  await core.commitHead('legacy', null, 'rev1', Buffer.from('ciphertext'));
  await assert.rejects(core.registerOwner('legacy', deleteToken), { code: 'owner-not-registered' });
  assert.equal(await core.verifyDeletionProof('legacy', '3'.repeat(64), '4'.repeat(64)), false);
});

test('deleting a project removes all revisions and prevents resurrection by late clients', async () => {
  const { core, store } = make();
  await core.registerOwner('project1', deleteToken);
  await core.putObject('project1', 'object1', Buffer.from('binary'));
  assert.equal((await core.commitHead('project1', null, 'rev1', Buffer.from('manifest'))).ok, true);
  await store.put('vault/project1/objects/legacy', Buffer.from('orphan'));
  await core.deleteProject('project1');
  await core.deleteProject('project1');
  const proof = createHmac('sha256', Buffer.from(deleteToken, 'hex'))
    .update(`project1:${'3'.repeat(64)}`).digest('hex');
  assert.equal(await core.verifyDeletionProof('project1', '3'.repeat(64), proof), true);
  assert([...store.objects.keys()].every((key) => !key.includes('project1')));
  assert([...store.objects.keys()].every((key) => !key.startsWith(`${core.projectPrefix('project1')}/`)));
  await assert.rejects(core.getHead('project1'), { code: 'project-deleted' });
  await assert.rejects(core.putObject('project1', 'object2', Buffer.from('stale')), { code: 'project-deleted' });
  await assert.rejects(core.commitHead('project1', null, 'rev2', Buffer.from('stale')), { code: 'project-deleted' });
});

test('deletion waits for an in-flight upload and erases its object', async () => {
  const { core, store } = make();
  await core.registerOwner('project1', deleteToken);
  const upload = core.createObjectUpload('project1', 'large', 10);
  upload.stream.write(Buffer.from('12345'));
  const deletion = core.deleteProject('project1');
  upload.stream.end(Buffer.from('67890'));
  await upload.completion;
  await deletion;
  assert.equal([...store.objects.keys()].filter((key) => key.startsWith(`${core.projectPrefix('project1')}/`)).length, 0);
});

test('deleted project refuses an upload before signalling binary-ready', async () => {
  const { core } = make();
  await core.deleteProject('project1');
  const upload = core.createObjectUpload('project1', 'object2', 1000);
  upload.completion.catch(() => undefined);
  await assert.rejects(upload.ready, { code: 'project-deleted' });
});

const token = 'a'.repeat(64);
async function managed(core, id, writable = true) {
  await core.beginNativeProject(id, token, writable);
  await core.beginNativeTransaction(id, token, 'initial', null);
  await core.putObject(id, 'keep', Buffer.from('original ciphertext'), token, 'initial');
  await core.commitHead(id, null, 'rev1', Buffer.from('initial manifest'), token, 'initial');
}
test('managed native policy is enforced on the server, including legacy calls', async () => {
  const { core } = make();
  await managed(core, 'sealed', false);
  assert.deepEqual(await core.getNativePolicy('sealed'), { writable: false });
  await assert.rejects(core.putObject('sealed', 'x', Buffer.from('x')), { code: 'forbidden' });
  await assert.rejects(core.beginNativeTransaction('sealed', token, 'edit', 'rev1'), { code: 'read-only' });
  await assert.rejects(core.commitHead('sealed', 'rev1', 'rev2', Buffer.from('x'), token, 'initial'), { code: 'read-only' });
  assert.deepEqual(await core.abortNativeProject('sealed', token), { aborted: false });
  await assert.rejects(core.registerOwner('sealed', deleteToken), { code: 'forbidden' });
  await core.putObject('legacy', 'mutable', Buffer.from('legacy'));
  assert.equal(await core.getNativePolicy('legacy'), null);
  await assert.rejects(core.beginNativeProject('legacy', token, true), { code: 'forbidden' });
});
test('managed transaction protects historical ciphertext and reclaims only newly staged keys', async () => {
  const { core, store } = make(); await managed(core, 'data');
  await core.beginNativeTransaction('data', token, 'edit', 'rev1');
  await assert.rejects(core.beginNativeTransaction('data', token, 'other', 'rev1'), { code: 'native-busy' });
  await assert.rejects(core.putObject('data', 'x', Buffer.from('x'), 'b'.repeat(64), 'edit'), { code: 'forbidden' });
  await assert.rejects(core.putObject('data', 'x', Buffer.from('x'), token), { code: 'native-transaction' });
  const upload = core.createObjectUpload('data', 'keep', 5, token, 'edit');
  await upload.ready; upload.stream.end('other');
  assert.deepEqual(await upload.completion, { existing: true });
  assert.equal((await core.getObject('data', 'keep')).toString(), 'original ciphertext');
  await core.putObject('data', 'new', Buffer.from('new bytes'), token, 'edit');
  assert.deepEqual(await core.abortNativeTransaction('data', token, 'edit'), { committed: false, head: 'rev1' });
  assert.equal(await core.getObject('data', 'new'), null);
  assert.equal((await core.getRevision('data', 'rev1')).toString(), 'initial manifest');
  assert(![...store.objects.keys()].some(key => key.startsWith(core.transactionPrefix('data'))));
});
test('failed HEAD publication recovers only its unpublished candidate and newly staged objects', async () => {
  const { core, store } = make(); await managed(core, 'data');
  await core.beginNativeTransaction('data', token, 'edit', 'rev1');
  await core.putObject('data', 'new', Buffer.from('new'), token, 'edit');
  const original = store.put.bind(store);
  store.put = async (key, bytes) => { if (key === core.headKey('data')) throw Error('simulated crash'); return original(key, bytes); };
  await assert.rejects(core.commitHead('data', 'rev1', 'rev2', Buffer.from('new'), token, 'edit'), /simulated crash/);
  store.put = original;
  const restarted = new StorageCore(store, { prefixSecret });
  assert.deepEqual(await restarted.abortNativeTransaction('data', token, 'edit'), { committed: false, head: 'rev1' });
  assert.equal(await restarted.getRevision('data', 'rev2'), null);
  assert.equal(await restarted.getObject('data', 'new'), null);
  assert.equal((await restarted.getObject('data', 'keep')).toString(), 'original ciphertext');
});
test('lost acknowledgement after HEAD preserves committed data and permits restart recovery', async () => {
  const { core, store } = make(); await managed(core, 'data');
  await core.beginNativeTransaction('data', token, 'edit', 'rev1');
  await core.putObject('data', 'new', Buffer.from('new'), token, 'edit');
  const original = store.deletePrefix.bind(store);
  store.deletePrefix = async () => { throw Error('lost acknowledgement'); };
  await assert.rejects(core.commitHead('data', 'rev1', 'rev2', Buffer.from('new'), token, 'edit'), /lost acknowledgement/);
  store.deletePrefix = original;
  const restarted = new StorageCore(store, { prefixSecret });
  assert.deepEqual(await restarted.abortNativeTransaction('data', token, 'edit'), { committed: true, head: 'rev2' });
  assert.equal((await restarted.getRevision('data', 'rev2')).toString(), 'new');
  assert.equal((await restarted.getObject('data', 'new')).toString(), 'new');
  assert.equal((await restarted.getRevision('data', 'rev1')).toString(), 'initial manifest');
});
test('expired transactions recover under the project lock before another writer starts', async () => {
  let now = 0; const store = new MemoryStore(), core = new StorageCore(store, { prefixSecret, now: () => now, transactionLifetime: 100 });
  await managed(core, 'data'); await core.beginNativeTransaction('data', token, 'edit', 'rev1');
  await core.putObject('data', 'orphan', Buffer.from('orphan'), token, 'edit');
  now = 101; await core.beginNativeTransaction('data', token, 'next', 'rev1');
  assert.equal(await core.getObject('data', 'orphan'), null);
  await assert.rejects(core.putObject('data', 'late', Buffer.from('late'), token, 'edit'), { code: 'native-transaction' });
  await core.abortNativeTransaction('data', token, 'next');
});
test('unpublished namespace cleanup is idempotent after a failed deletion', async () => {
  const { core, store } = make(); await core.beginNativeProject('draft', token, false);
  await core.beginNativeTransaction('draft', token, 'initial', null);
  await core.putObject('draft', 'new', Buffer.from('new'), token, 'initial');
  const original = store.deletePrefix.bind(store); store.deletePrefix = async () => { throw Error('interrupted'); };
  await assert.rejects(core.abortNativeProject('draft', token), /interrupted/);
  store.deletePrefix = original;
  assert.deepEqual(await core.abortNativeProject('draft', token), { aborted: true });
  assert(![...store.objects.keys()].some(key => key.startsWith(core.projectPrefix('draft') + '/')));
  await assert.rejects(core.beginNativeProject('draft', token, false), { code: 'project-deleted' });
});
test('legacy revisions cannot be overwritten by reusing a revision ID', async () => {
  const { core } = make(); await core.commitHead('legacy', null, 'r1', Buffer.from('one'));
  await assert.rejects(core.commitHead('legacy', 'r1', 'r1', Buffer.from('two')), { code: 'immutable-revision' });
  assert.equal((await core.getRevision('legacy','r1')).toString(),'one');
});
