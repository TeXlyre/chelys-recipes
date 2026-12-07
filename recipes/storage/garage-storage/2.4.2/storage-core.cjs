// recipes/storage/garage-storage/2.4.2/storage-core.cjs
'use strict';

const { createHmac, createHash, timingSafeEqual } = require('node:crypto');
const { PassThrough } = require('node:stream');

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HEX_KEY = /^[a-f0-9]{64}$/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const CATALOGUE_KEY = 'vault/catalogue';

function assertOpaqueId(value, label) {
	if (typeof value !== 'string' || !OPAQUE_ID.test(value)) throw new Error(`Invalid ${label}`);
	return value;
}

function storageError(code, message) {
	return Object.assign(new Error(message), { code });
}

class StorageCore {
	constructor(store, { prefixSecret, now = Date.now, transactionLifetime = 24 * 60 * 60 * 1000 }) {
		if (!HEX_KEY.test(prefixSecret ?? '')) throw new Error('Storage prefix secret is required');
		this.store = store;
		this.prefixSecret = Buffer.from(prefixSecret, 'hex');
		this.commitQueues = new Map();
		this.now = now;
		this.transactionLifetime = transactionLifetime;
	}

	projectPrefix(projectId) {
		return `vault/h-${createHmac('sha256', this.prefixSecret)
			.update(assertOpaqueId(projectId, 'project id')).digest('hex')}`;
	}

	deletedKey(projectId) {
		return `vault/.deleted/${this.projectPrefix(projectId).slice('vault/'.length)}`;
	}

	ownerKey(projectId) {
		return `vault/.owners/${this.projectPrefix(projectId).slice('vault/'.length)}`;
	}

	headKey(projectId) { return `${this.projectPrefix(projectId)}/HEAD`; }
	revisionKey(projectId, revisionId) {
		return `${this.projectPrefix(projectId)}/revisions/${assertOpaqueId(revisionId, 'revision id')}`;
	}
	objectKey(projectId, objectId) {
		return `${this.projectPrefix(projectId)}/objects/${assertOpaqueId(objectId, 'object id')}`;
	}

	policyKey(projectId) { return `vault/.native/${this.projectPrefix(projectId).slice('vault/'.length)}`; }

	async nativePolicy(projectId, allowDeleted = false) {
		if (!allowDeleted) await this.assertActive(projectId);
		const bytes = await this.store.get(this.policyKey(projectId));
		if (!bytes) return null;
		const policy = JSON.parse(bytes.toString('utf8'));
		if (!HEX_KEY.test(policy.tokenHash) || typeof policy.writable !== 'boolean') throw Error('Invalid native storage policy');
		return policy;
	}

	async getNativePolicy(projectId) {
		const policy = await this.nativePolicy(projectId);
		return policy ? { writable: policy.writable } : null;
	}

	async beginNativeProject(projectId, token, writable) {
		if (typeof token !== 'string' || !HEX_KEY.test(token) || typeof writable !== 'boolean') throw Error('Invalid native storage authorization');
		return this.#withProjectLock(projectId, async () => {
			const previous = await this.nativePolicy(projectId);
			if (previous) {
				if (previous.tokenHash !== digest(token) || previous.writable !== writable || await this.getHead(projectId) !== null) throw storageError('forbidden', 'Native project already exists');
				return;
			}
			if (await this.store.get(this.ownerKey(projectId)) !== null) throw storageError('forbidden', 'Existing project cannot be adopted');
			for await (const _ of this.store.listKeys(`${this.projectPrefix(projectId)}/`)) throw storageError('forbidden', 'Existing project cannot be adopted');
			await this.store.put(this.policyKey(projectId), Buffer.from(JSON.stringify({ tokenHash: digest(token), writable })));
		});
	}

	async requireNativeToken(projectId, token, allowDeleted = false) {
		const policy = await this.nativePolicy(projectId, allowDeleted);
		if (!policy || typeof token !== 'string' || !HEX_KEY.test(token) || !timingSafeEqual(Buffer.from(policy.tokenHash, 'hex'), Buffer.from(digest(token), 'hex'))) throw storageError('forbidden', 'Native project write authorization required');
		return policy;
	}

	transactionPrefix(projectId) { return `vault/.native-transactions/${this.projectPrefix(projectId).slice('vault/'.length)}/`; }
	transactionKey(projectId) { return `${this.transactionPrefix(projectId)}state`; }
	async transaction(projectId) {
		const bytes = await this.store.get(this.transactionKey(projectId));
		if (!bytes) return null;
		const state = JSON.parse(bytes.toString('utf8'));
		assertOpaqueId(state.id, 'transaction id');
		if (state.base !== null) assertOpaqueId(state.base, 'base revision');
		if (state.candidate !== undefined) assertOpaqueId(state.candidate, 'candidate revision');
		if (!Number.isFinite(state.touched)) throw Error('Invalid native transaction state');
		return state;
	}
	async saveTransaction(projectId, state) {
		await this.store.put(this.transactionKey(projectId), Buffer.from(JSON.stringify(state)));
	}

	// All managed mutations require a durable exclusive transaction. The ledger
	// records only keys absent before the transaction, before writing their bytes.
	async beginNativeTransaction(projectId, token, id, expectedHead) {
		assertOpaqueId(id, 'transaction id');
		if (expectedHead !== null) assertOpaqueId(expectedHead, 'expected revision id');
		return this.#withProjectLock(projectId, async () => {
			const policy = await this.requireNativeToken(projectId, token);
			const head = await this.getHead(projectId);
			if (head !== expectedHead) throw storageError('stale-head', 'Remote HEAD changed');
			if (!policy.writable && head !== null) throw storageError('read-only', 'Native project is sealed read-only');
			const state = await this.transaction(projectId);
			if (state) {
				if (state.candidate === head && head !== null) await this.finishNativeTransaction(projectId, state, head);
				else if (state.id === id && state.base === head && !state.candidate) {
					await this.saveTransaction(projectId, { ...state, touched: this.now() }); return;
				} else if (this.now() - state.touched >= this.transactionLifetime) await this.finishNativeTransaction(projectId, state, head);
				else throw storageError('native-busy', 'Another native transaction is in progress');
			}
			await this.saveTransaction(projectId, { id, base: head, touched: this.now() });
		});
	}

	async authorizeNativeWrite(projectId, token, transactionId) {
		const policy = await this.nativePolicy(projectId);
		if (!policy) return null; // legacy projects retain their existing object semantics
		await this.requireNativeToken(projectId, token);
		const head = await this.getHead(projectId);
		if (!policy.writable && head !== null) throw storageError('read-only', 'Native project is sealed read-only');
		const state = await this.transaction(projectId);
		if (!state || state.id !== transactionId || state.base !== head || state.candidate) throw storageError('native-transaction', 'Active native transaction required');
		state.touched = this.now(); await this.saveTransaction(projectId, state);
		return state;
	}

	async finishNativeTransaction(projectId, state, head) {
		const committed = head !== null && head === state.candidate;
		if (!committed && head !== state.base) throw storageError('native-transaction', 'Cannot safely recover native transaction');
		const prefix = `${this.transactionPrefix(projectId)}objects/`;
		if (!committed) {
			// No other managed writer could commit while this transaction was active.
			// Historical objects were excluded when each ledger entry was created.
			for await (const key of this.store.listKeys(prefix)) await this.store.delete(this.objectKey(projectId, key.slice(prefix.length)));
			if (state.candidate) await this.store.delete(this.revisionKey(projectId, state.candidate));
		}
		await this.store.deletePrefix(prefix);
		await this.store.delete(this.transactionKey(projectId));
		return { committed, head };
	}

	async abortNativeTransaction(projectId, token, id) {
		assertOpaqueId(id, 'transaction id');
		return this.#withProjectLock(projectId, async () => {
			await this.requireNativeToken(projectId, token);
			const state = await this.transaction(projectId), head = await this.getHead(projectId);
			if (!state) return { committed: false, head };
			if (state.id !== id) throw storageError('native-busy', 'Different native transaction is active');
			return this.finishNativeTransaction(projectId, state, head);
		});
	}

	async abortNativeProject(projectId, token) {
		return this.#withProjectLock(projectId, async () => {
			await this.requireNativeToken(projectId, token, true);
			const head = await this.store.get(this.headKey(projectId));
			if (head !== null) {
				const state = await this.transaction(projectId);
				if (state?.candidate === head.toString('utf8')) await this.finishNativeTransaction(projectId, state, state.candidate);
				return { aborted: false };
			}
			// Tombstone first so late uploads cannot resurrect the unpublished namespace.
			// A retry can finish cleanup if deletion failed after the tombstone.
			await this.store.put(this.deletedKey(projectId), Buffer.from('deleted'));
			await this.store.deletePrefix(`${this.projectPrefix(projectId)}/`);
			await this.store.deletePrefix(this.transactionPrefix(projectId));
			return { aborted: true };
		});
	}

	async assertActive(projectId) {
		if (await this.store.get(this.deletedKey(projectId)) !== null) {
			throw storageError('project-deleted', 'Remote project has been permanently deleted');
		}
	}

	async registerOwner(projectId, token) {
		assertOpaqueId(projectId, 'project id');
		if (typeof token !== 'string' || !HEX_KEY.test(token)) {
			throw new Error('Invalid project deletion key');
		}
		return this.#withProjectLock(projectId, async () => {
			await this.assertActive(projectId);
			if (await this.nativePolicy(projectId)) throw storageError('forbidden', 'Managed native project uses its own authorization');
			const previous = await this.store.get(this.ownerKey(projectId));
			if (previous !== null) {
				if (previous.toString('utf8') !== token) {
					throw storageError('forbidden', 'This project is owned by another client');
				}
				return;
			}
			if (await this.store.get(this.headKey(projectId)) !== null) {
				throw storageError('owner-not-registered', 'Existing project has no verifiable deletion owner');
			}
			for await (const _ of this.store.listKeys(`${this.projectPrefix(projectId)}/`)) {
				throw storageError('owner-not-registered', 'Existing project has no verifiable deletion owner');
			}
			await this.store.put(this.ownerKey(projectId), Buffer.from(token, 'utf8'));
		});
	}

	async verifyDeletionProof(projectId, nonce, proof) {
		assertOpaqueId(projectId, 'project id');
		if (typeof nonce !== 'string' || !HEX_KEY.test(nonce) ||
			typeof proof !== 'string' || !HEX_KEY.test(proof)) return false;
		const token = await this.store.get(this.ownerKey(projectId));
		if (!token || !HEX_KEY.test(token.toString('utf8'))) return false;
		const expected = createHmac('sha256', Buffer.from(token.toString('utf8'), 'hex'))
			.update(`${projectId}:${nonce}`).digest();
		return timingSafeEqual(Buffer.from(proof, 'hex'), expected);
	}

	getCatalogue() { return this.store.get(CATALOGUE_KEY); }
	putCatalogue(bytes) { return this.store.put(CATALOGUE_KEY, bytes); }

	async getHead(projectId) {
		await this.assertActive(projectId);
		const value = await this.store.get(this.headKey(projectId));
		return value === null ? null : value.toString('utf8');
	}

	async getRevision(projectId, revisionId) {
		await this.assertActive(projectId);
		return this.store.get(this.revisionKey(projectId, revisionId));
	}

	async getObject(projectId, objectId) {
		await this.assertActive(projectId);
		return this.store.get(this.objectKey(projectId, objectId));
	}

	async getObjectStream(projectId, objectId) {
		await this.assertActive(projectId);
		return this.store.getStream(this.objectKey(projectId, objectId));
	}

	putObject(projectId, objectId, bytes, token, transactionId) {
		return this.#withProjectLock(projectId, async () => {
			await this.assertActive(projectId);
			const managed = await this.authorizeNativeWrite(projectId, token, transactionId);
			const key = this.objectKey(projectId, objectId);
			if (managed && await this.objectExists(key)) return { existing: true };
			if (managed) await this.store.put(`${this.transactionPrefix(projectId)}objects/${objectId}`, Buffer.alloc(0));
			await this.store.put(key, bytes);
			return { existing: false };
		});
	}

	putObjectStream(projectId, objectId, body, size, token, transactionId) {
		return this.#withProjectLock(projectId, async () => {
			await this.assertActive(projectId);
			return this.writeObjectStream(projectId, objectId, body, size, token, transactionId);
		});
	}

	async objectExists(key) {
		if (this.store.exists) return this.store.exists(key);
		return await this.store.get(key) !== null;
	}

	async writeObjectStream(projectId, objectId, body, size, token, transactionId, onReady = () => {}) {
		const managed = await this.authorizeNativeWrite(projectId, token, transactionId);
		const key = this.objectKey(projectId, objectId);
		const exists = !!managed && await this.objectExists(key);
		if (managed && !exists) await this.store.put(`${this.transactionPrefix(projectId)}objects/${objectId}`, Buffer.alloc(0));
		onReady();
		// Encrypted content-addressed objects have randomized ciphertext. Keep the first
		// committed ciphertext rather than replacing it on deduplication.
		if (exists) {
			let received = 0;
			for await (const chunk of body) received += chunk.length;
			if (received !== size) throw Error('Binary size does not match request');
		} else await this.store.putStream(key, body, size);
		return { existing: exists };
	}

	async commitHead(projectId, expectedHead, newRevision, manifest, token, transactionId) {
		assertOpaqueId(projectId, 'project id');
		assertOpaqueId(newRevision, 'revision id');
		if (expectedHead !== null && expectedHead !== undefined) {
			assertOpaqueId(expectedHead, 'expected revision id');
		}
		return this.#withProjectLock(projectId, async () => {
			const state = await this.authorizeNativeWrite(projectId, token, transactionId);
			const currentHead = await this.getHead(projectId);
			if (currentHead !== (expectedHead ?? null)) return { ok: false, head: currentHead };
			const key = this.revisionKey(projectId, newRevision);
			const previous = await this.store.get(key);
			if (previous !== null && (state || !previous.equals(manifest))) throw storageError('immutable-revision', 'Revision already exists');
			if (state) {
				state.candidate = newRevision; await this.saveTransaction(projectId, state);
			}
			if (previous === null) await this.store.put(key, manifest);
			await this.store.put(this.headKey(projectId), Buffer.from(newRevision, 'utf8'));
			if (state) await this.finishNativeTransaction(projectId, state, newRevision);
			return { ok: true, head: newRevision };
		});
	}

	createObjectUpload(projectId, objectId, size, token, transactionId) {
		const stream = new PassThrough();
		stream.on('error', () => {}); // stream failures are propagated through completion
		let resolveReady;
		let rejectReady;
		const ready = new Promise((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});
		const completion = this.#withProjectLock(projectId, async () => {
			await this.assertActive(projectId);
			return this.writeObjectStream(projectId, objectId, stream, size, token, transactionId, resolveReady);
		}).catch((error) => {
			rejectReady(error);
			stream.destroy(error);
			throw error;
		});
		return { stream, ready, completion };
	}

	deleteProject(projectId) {
		return this.#withProjectLock(projectId, async () => {
			await this.store.put(this.deletedKey(projectId), Buffer.from('deleted'));
			await this.store.deletePrefix(`${this.projectPrefix(projectId)}/`);
			await this.store.deletePrefix(`vault/${assertOpaqueId(projectId, 'project id')}/`);
			return { deleted: true };
		});
	}

	async migrateLegacyPrefixes() {
		for (const prefix of await this.store.listProjectPrefixes()) {
			const id = prefix.slice('vault/'.length, -1);
			if (id.startsWith('h-') || id.startsWith('.') || !OPAQUE_ID.test(id)) continue;
			const keys = [];
			for await (const key of this.store.listKeys(prefix)) keys.push(key);
			for (const source of keys) {
				await this.store.copy(source, `${this.projectPrefix(id)}/${source.slice(prefix.length)}`);
			}
			await this.store.deletePrefix(prefix);
		}
	}

	async #withProjectLock(projectId, operation) {
		assertOpaqueId(projectId, 'project id');
		const previous = this.commitQueues.get(projectId) ?? Promise.resolve();
		const run = previous.then(operation, operation);
		const tail = run.then(() => undefined, () => undefined);
		this.commitQueues.set(projectId, tail);
		try {
			return await run;
		} finally {
			if (this.commitQueues.get(projectId) === tail) this.commitQueues.delete(projectId);
		}
	}
}

module.exports = { CATALOGUE_KEY, StorageCore, assertOpaqueId };
