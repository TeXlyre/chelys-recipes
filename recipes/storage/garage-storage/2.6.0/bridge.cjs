// bridges/storage/1/bridge.cjs
'use strict';

const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { WebSocketServer } = require('ws');
const storage = require('./storage-backend.cjs');

const PORT = Number(process.env.WS_PORT || 7060);
const CHUNK_SIZE = 256 * 1024;
const MAX_SMALL_UPLOAD = 16 * 1024 * 1024;
function sendJson(ws, value) { ws.send(JSON.stringify(value)); }
function fail(ws, id, code, message, extra = {}) {
	sendJson(ws, { id, type: 'result', ok: false, error: { code, message, ...extra } });
}
function parseSize(value) {
	if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid binary size');
	return value;
}
function sendBinary(ws, bytes) {
	return new Promise((resolve, reject) => {
		ws.send(bytes, { binary: true }, (error) => error ? reject(error) : resolve());
	});
}

async function sendBinaryResult(ws, id, result) {
	if (result === null) return fail(ws, id, 'not-found', 'Stored value not found');
	const { body, size } = Buffer.isBuffer(result)
		? { body: [result], size: result.length } : result;
	sendJson(ws, { id, type: 'binaryStart', ok: true, size });
	for await (const raw of body) {
		const chunk = Buffer.from(raw);
		for (let offset = 0; offset < chunk.length; offset += CHUNK_SIZE) {
			await sendBinary(ws, chunk.subarray(offset, offset + CHUNK_SIZE));
		}
	}
	sendJson(ws, { id, type: 'binaryEnd', ok: true });
}

function clearUploadTimer(ws) { clearTimeout(ws.uploadTimer); ws.uploadTimer = undefined; }
function armUploadTimer(ws) {
	clearUploadTimer(ws);
	ws.uploadTimer = setTimeout(() => { if (ws.upload?.stream) ws.upload.stream.destroy(Error('Upload timed out')); ws.terminate(); }, 60_000);
}

function beginBufferedUpload(ws, request, finish) {
	const size = parseSize(request.size);
	if (size > MAX_SMALL_UPLOAD) throw new Error('Upload is too large for this operation');
	ws.upload = { id: request.id, size, received: 0, chunks: [], finish };
	armUploadTimer(ws);
	sendJson(ws, { id: request.id, type: 'ready', ok: true });
}

async function beginObjectUpload(ws, request) {
	const size = parseSize(request.size);
	const upload = storage.createObjectUpload(request.projectId, request.objectId, size, request.nativeToken, request.transactionId);
	upload.completion.catch(() => undefined);
	await upload.ready;
	if (ws.readyState !== 1) { upload.stream.destroy(new Error('WebSocket closed')); return; }
	ws.upload = { id: request.id, size, received: 0,
		stream: upload.stream, completion: upload.completion };
	armUploadTimer(ws);
	sendJson(ws, { id: request.id, type: 'ready', ok: true });
}

async function finishUpload(ws, request) {
	const upload = ws.upload;
	if (!upload || upload.id !== request.id) throw new Error('No matching binary upload');
	if (upload.received !== upload.size) throw new Error('Binary size does not match request');
	ws.upload = null;
	clearUploadTimer(ws);
	if (upload.stream) {
		upload.stream.end();
		const result = await upload.completion;
		sendJson(ws, { id: request.id, type: 'result', ok: true, ...(result ?? {}) });
		return;
	}
	const result = await upload.finish(Buffer.concat(upload.chunks, upload.received));
	if (result?.ok === false) {
		fail(ws, request.id, 'stale-head', 'Remote HEAD changed', { head: result.head });
		return;
	}
	sendJson(ws, { id: request.id, type: 'result', ok: true, ...(result ?? {}) });
}

async function handleRequest(ws, request) {
	if (!request || typeof request !== 'object' || typeof request.id !== 'string') {
		throw new Error('Invalid request');
	}
	if (request.type === 'binaryEnd') return finishUpload(ws, request);
	if (ws.upload) throw new Error('Finish the active binary upload first');

	switch (request.op) {
		case 'hello':
			sendJson(ws, { id: request.id, type: 'result', ok: true,
				protocol: 'texlyre-storage', version: 1,
				chunkSize: CHUNK_SIZE, maxBufferedSize: MAX_SMALL_UPLOAD,
				...(storage.getNativePolicy ? { nativePolicy: 1 } : {}) });
			return;
		case 'getNativePolicy':
			if (!storage.getNativePolicy) return fail(ws, request.id, 'unsupported-operation', 'Native policy unavailable');
			sendJson(ws, { id: request.id, type: 'result', ok: true, nativePolicy: await storage.getNativePolicy(request.projectId) });
			return;
		case 'beginNativeProject':
			if (!storage.beginNativeProject) return fail(ws, request.id, 'unsupported-operation', 'Native policy unavailable');
			await storage.beginNativeProject(request.projectId, request.nativeToken, request.writable);
			sendJson(ws, { id: request.id, type: 'result', ok: true });
			return;
		case 'beginNativeTransaction':
			if (!storage.beginNativeTransaction) return fail(ws, request.id, 'unsupported-operation', 'Native transactions unavailable');
			await storage.beginNativeTransaction(request.projectId, request.nativeToken, request.transactionId, request.expectedHead ?? null);
			sendJson(ws, { id: request.id, type: 'result', ok: true });
			return;
		case 'abortNativeTransaction':
			if (!storage.abortNativeTransaction) return fail(ws, request.id, 'unsupported-operation', 'Native transactions unavailable');
			sendJson(ws, { id: request.id, type: 'result', ok: true, ...await storage.abortNativeTransaction(request.projectId, request.nativeToken, request.transactionId) });
			return;
		case 'abortNativeProject':
			if (!storage.abortNativeProject) return fail(ws, request.id, 'unsupported-operation', 'Native policy unavailable');
			sendJson(ws, { id: request.id, type: 'result', ok: true, ...await storage.abortNativeProject(request.projectId, request.nativeToken) });
			return;
		case 'getCatalogue':
			return sendBinaryResult(ws, request.id, await storage.getCatalogue());
		case 'putCatalogue':
			return beginBufferedUpload(ws, request, (bytes) => storage.putCatalogue(bytes));
		case 'registerOwner':
			await storage.registerOwner(request.projectId, request.token);
			sendJson(ws, { id: request.id, type: 'result', ok: true });
			return;
		case 'getDeleteChallenge':
			ws.deleteChallenge = { nonce: randomBytes(32).toString('hex'), expires: Date.now() + 60_000 };
			sendJson(ws, { id: request.id, type: 'result', ok: true, nonce: ws.deleteChallenge.nonce });
			return;
		case 'deleteProject': {
			const challenge = ws.deleteChallenge;
			ws.deleteChallenge = null;
			if (!challenge || Date.now() > challenge.expires ||
				!await storage.verifyDeletionProof(request.projectId, challenge.nonce, request.proof)) {
				fail(ws, request.id, 'forbidden', 'Invalid or expired deletion authorization');
				return;
			}
			sendJson(ws, { id: request.id, type: 'result', ok: true,
				...await storage.deleteProject(request.projectId) });
			return;
		}
		case 'getHead':
			sendJson(ws, { id: request.id, type: 'result', ok: true,
				head: await storage.getHead(request.projectId) });
			return;
		case 'getRevision':
			return sendBinaryResult(ws, request.id,
				await storage.getRevision(request.projectId, request.revisionId));
		case 'getObject':
			return sendBinaryResult(ws, request.id,
				await storage.getObjectStream(request.projectId, request.objectId));
		case 'putObject':
			return beginObjectUpload(ws, request);
		case 'commitHead':
			return beginBufferedUpload(ws, request, (manifest) => storage.commitHead(
				request.projectId, request.expectedHead ?? null, request.newRevision, manifest, request.nativeToken, request.transactionId));
		default:
			fail(ws, request.id, 'unsupported-operation', `Unsupported operation: ${String(request.op)}`);
	}
}

async function startBridge() {
	await storage.migrateLegacyPrefixes();
	const server = new WebSocketServer({ host: '0.0.0.0', port: PORT, maxPayload: MAX_SMALL_UPLOAD });
	server.on('connection', (ws) => {
		ws.upload = null;
		let pending = Promise.resolve(), queued = 0;
		ws.on('message', (data, isBinary) => {
			queued += data.length;
			if (queued > 32 * 1024 * 1024) { ws.terminate(); return; }
			pending = pending.then(async () => {
				queued -= data.length;
				if (ws.readyState !== 1) return;
				let requestId = ws.upload?.id ?? 'unknown';
				try {
					if (isBinary) {
						const upload = ws.upload;
						if (!upload) throw new Error('Unexpected binary frame');
						const chunk = Buffer.from(data);
						if (upload.received + chunk.length > upload.size) {
							throw new Error('Binary upload exceeds declared size');
						}
						upload.received += chunk.length;
						armUploadTimer(ws);
						if (upload.stream) {
							if (!upload.stream.write(chunk)) {
								ws.pause();
								try { await once(upload.stream, 'drain'); } finally { ws.resume(); }
							}
						} else upload.chunks.push(chunk);
						return;
					}
					const request = JSON.parse(data.toString('utf8'));
					requestId = typeof request?.id === 'string' ? request.id : requestId;
					await handleRequest(ws, request);
				} catch (error) {
					clearUploadTimer(ws);
					if (ws.upload?.stream) ws.upload.stream.destroy(error);
					ws.upload = null;
					fail(ws, requestId,
						typeof error?.code === 'string' ? error.code : 'request-failed',
						error instanceof Error ? error.message : 'Request failed');
				}
			}).catch(() => ws.terminate());
		});
		ws.on('error', () => ws.terminate());
		ws.on('close', () => {
			clearUploadTimer(ws);
			if (ws.upload?.stream) ws.upload.stream.destroy(new Error('WebSocket closed'));
			ws.upload = null;
		});
	});
	server.on('listening', () => {
		console.log(`[storage-bridge] listening on ws://0.0.0.0:${PORT}`);
	});
	server.on('error', (error) => {
		console.error('[storage-bridge]', error);
		process.exitCode = 1;
	});
}

startBridge().catch((error) => {
	console.error('[storage-bridge] startup migration failed:', error);
	process.exitCode = 1;
});
