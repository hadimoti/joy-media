import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { ProjectFolderLegacyAdmissionError } from '@joy-media/project-persistence/desktop';
import { ProjectFolderServiceError } from './project-folder-worker-protocol.js';
import { describe, expect, it, vi } from 'vitest';
import { ProjectFolderWorkerClient, ProjectFolderWorkerOutcomeUnknownError, createProjectFolderPorts, createProjectFolderControl } from './project-folder-service.js';
import type { ProjectHeadPort, ProjectDocumentPort } from '../main/media-channel.js';

class FakeWorker extends EventEmitter {
  readonly postMessage = vi.fn((_message: unknown) => {});
  readonly terminate = vi.fn(async () => 0);
  asWorker(): Worker { return this as unknown as Worker; }
}

describe('project folder worker client', () => {
  it('keeps logical preview URLs usable across eviction of idle snapshots', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-stream-control-'));
    const path = join(root, 'original.bin');
    const bytes = 33 * 1024 * 1024;
    writeFileSync(path, Buffer.alloc(bytes, 23));
    const sha256 = 'b'.repeat(64), mimeType = 'audio/wav';
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const control = createProjectFolderControl(client);
    const resident = new Map<string, string>();
    const draftId='folder-replacement-0123456789abcdef';
    const draft={kind:'audio' as const,sha256,bytes,mimeType};
    let draftPreparations=0;
    let sequence = 0;
    let maxResident = 0;
    worker.postMessage.mockImplementation(message => {
      const req = message as { requestId: string; operation: string; projectId: string; payload: { token?: string; assetId?: string } };
      let value: unknown = { kind: 'unavailable' };
      if (req.operation === 'media.preview') {
        if (resident.size < 8) {
          if(req.payload.assetId===draftId){
            expect(req.payload).toMatchObject({assetId:draftId,mode:'stream',draft});
            draftPreparations++;
          }
          const token = (++sequence).toString(16).padStart(48,'0');
          resident.set(token, req.payload.assetId!);
          maxResident = Math.max(maxResident, resident.size);
          value = { kind: 'bound', value: { kind: 'stream', token, bytes, sha256, mimeType } };
        }
      } else if (req.operation === 'media.preview.access' && resident.has(req.payload.token!)) {
        value = { kind: 'bound', value: { kind: 'stream-access', token: req.payload.token, bytes, sha256, mimeType, path } };
      } else if (req.operation === 'media.preview.release') {
        resident.delete(req.payload.token!); value = { kind: 'released' };
      }
      worker.emit('message', { version: 1, requestId: req.requestId, ok: true, value });
    });
    const tokens: string[] = [];
    const url = (token: string) => 'joy-media-app://renderer/_joy-folder-preview/' + token;
    const readRange = async (token: string) => {
      const response = await control.servePreview(new Request(url(token), { headers: { range: 'bytes=3-5' } }));
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe('bytes 3-5/' + bytes);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([23,23,23]));
    };
    try {
      for (let i=0; i<10; i++) {
        const stream = await control.preview('p1', { assetId: i===0?draftId:'asset-'+i, mode: 'stream', ...(i===0?{draft}:{}) }) as { kind: string; token: string };
        expect(stream).toMatchObject({ kind: 'stream', bytes, sha256, mimeType });
        expect(stream.token).toMatch(/^[a-f0-9]{48}$/u);
        tokens.push(stream.token);
        await readRange(stream.token);
      }
      expect(new Set(tokens).size).toBe(10);
      expect(maxResident).toBe(8);
      expect([...resident.values()]).not.toContain(draftId);
      await readRange(tokens[0]!);
      expect([...resident.values()]).toContain(draftId);
      expect(draftPreparations).toBe(2);
      expect((await control.servePreview(new Request(url(tokens[0]!), { method: 'HEAD' }))).headers.get('content-length')).toBe(String(bytes));
      expect((await control.servePreview(new Request(url(tokens[0]!)+'?extra=1'))).status).toBe(404);
      expect(await control.releasePreview('foreign', tokens[0]!)).toEqual({ kind: 'pending' });
      const active = await control.servePreview(new Request(url(tokens[0]!)));
      const reader = active.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      await reader.cancel();
      expect(await control.releasePreview('p1', tokens[0]!)).toEqual({ kind: 'released' });
      expect((await control.servePreview(new Request(url(tokens[0]!)))).status).toBe(404);
      await control.revokePreviewStreams();
      expect(resident.size).toBe(0);
      expect((await control.servePreview(new Request(url(tokens[9]!)))).status).toBe(404);
      const fresh = await control.preview('p1', { assetId: 'asset-0', mode: 'stream' }) as { token: string };
      await readRange(fresh.token);
      await control.revokePreviewStreams();
    } finally { await control.stopPreviewStreams(); rmSync(root, { recursive: true, force: true }); }
  });

  it('preserves explicit unbound or not-declared fallback with every resident reader active', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-stream-capacity-'));
    const path = join(root,'original.bin'), bytes = 33 * 1024 * 1024;
    writeFileSync(path,Buffer.alloc(bytes,23));
    const sha256='b'.repeat(64), mimeType='audio/wav';
    const worker=new FakeWorker(), client=new ProjectFolderWorkerClient(worker.asWorker());
    const control=createProjectFolderControl(client);
    let next=0;
    worker.postMessage.mockImplementation(message => {
      const req=message as { requestId: string; operation: string; projectId: string; payload: { token?: string; assetId?: string; mode?: string } };
      let value: unknown={kind:'released'};
      if(req.operation==='media.preview') {
        if(req.payload.mode==='probe-stream') {
          value=req.projectId==='legacy' ? {kind:'unbound'} : {kind:'bound',value:{kind:req.payload.assetId==='unsaved'?'not-declared':'available'}};
        } else value={kind:'bound',value:{kind:'stream',token:(++next).toString(16).padStart(48,'0'),bytes,sha256,mimeType}};
      } else if(req.operation==='media.preview.access') value={kind:'bound',value:{kind:'stream-access',token:req.payload.token,bytes,sha256,mimeType,path}};
      worker.emit('message',{version:1,requestId:req.requestId,ok:true,value});
    });
    const readers: ReadableStreamDefaultReader<Uint8Array>[]=[];
    try {
      for(let i=0;i<8;i++){
        const p=await control.preview('p1',{assetId:'asset-'+i,mode:'stream'}) as {token:string};
        const response=await control.servePreview(new Request('joy-media-app://renderer/_joy-folder-preview/'+p.token));
        expect(response.status).toBe(200);
        const reader=response.body!.getReader();readers.push(reader);
        expect((await reader.read()).done).toBe(false);
      }
      expect(await control.preview('legacy',{assetId:'legacy',mode:'stream'})).toEqual({kind:'unbound'});
      expect(await control.preview('p1',{assetId:'unsaved',mode:'stream'})).toEqual({kind:'not-declared'});
      expect(await control.preview('p1',{assetId:'ninth',mode:'stream'})).toEqual({kind:'unavailable'});
      expect(next).toBe(8);
    } finally {
      await Promise.allSettled(readers.map(reader=>reader.cancel()));
      await control.revokePreviewStreams();
      await control.stopPreviewStreams();
      rmSync(root,{recursive:true,force:true});
    }
  });

  it('holds submitted recovery publication until its receipt settles, refuses late abort and new uploads', async () => {
    const worker=new FakeWorker(),client=new ProjectFolderWorkerClient(worker.asWorker());
    const control=createProjectFolderControl(client);
    const token='a'.repeat(48);
    const begin={action:'begin' as const,assetId:'large',expectedRevision:'r1',sha256:'b'.repeat(64),bytes:17*1024*1024};
    const started=control.restoreStream('p1',begin);
    const req=worker.postMessage.mock.calls[0]?.[0] as {requestId:string};
    worker.emit('message',{version:1,requestId:req.requestId,ok:true,value:{kind:'bound',value:{kind:'begun',token,revision:begin.expectedRevision,sha256:begin.sha256,bytes:begin.bytes}}});
    expect(await started).toMatchObject({kind:'begun',token});
    const finish=control.restoreStream('p1',{action:'finish',token});
    expect(control.hasRecoveryPublication()).toBe(true);
    let drained=false;
    const closing=control.waitForRecoveryPublications().then(()=>{drained=true;});
    expect(await control.restoreStream('p1',{action:'abort',token})).toEqual({kind:'unavailable'});
    expect(await control.restoreStream('p2',begin)).toEqual({kind:'unavailable'});
    expect(drained).toBe(false);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    const last=worker.postMessage.mock.calls[1]?.[0] as {requestId:string};
    const receipt={kind:'restored',revision:'r1',sha256:begin.sha256,bytes:begin.bytes};
    worker.emit('message',{version:1,requestId:last.requestId,ok:true,value:{kind:'bound',value:receipt}});
    expect(await finish).toEqual(receipt);
    await closing;
    expect(drained).toBe(true);
    expect(control.hasRecoveryPublication()).toBe(false);
  });

  it('scopes general import tokens to the import operation, not recovery or replacement',async()=>{
    const worker=new FakeWorker(),client=new ProjectFolderWorkerClient(worker.asWorker()),control=createProjectFolderControl(client);
    const token='a'.repeat(48),assetId='folder-import-'+'b'.repeat(32);
    const begin={action:'begin-import' as const,assetId,expectedRevision:'r1',sha256:'c'.repeat(64),bytes:4,mediaKind:'audio' as const,displayName:'Test.wav',mimeType:'audio/wav'};
    expect(await control.restoreStream('p1',begin)).toEqual({kind:'unavailable'});
    expect(await control.restoreStream('p1',begin,true)).toEqual({kind:'unavailable'});
    const pending=control.restoreStream('p1',begin,'import');
    const req=worker.postMessage.mock.calls[0]?.[0] as {requestId:string};
    worker.emit('message',{version:1,requestId:req.requestId,ok:true,value:{kind:'bound',value:{kind:'begun',token,revision:'r1',sha256:begin.sha256,bytes:4,assetId}}});
    expect(await pending).toMatchObject({kind:'begun',assetId,token});
    expect(await control.restoreStream('p1',{action:'finish',token},true)).toEqual({kind:'unavailable'});
    expect(await control.restoreStream('p1',{action:'abort',token})).toEqual({kind:'unavailable'});
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const finish=control.restoreStream('p1',{action:'finish',token},'import');
    const last=worker.postMessage.mock.calls[1]?.[0] as {requestId:string};
    const receipt={kind:'added',revision:'r1',sha256:begin.sha256,bytes:4,assetId};
    worker.emit('message',{version:1,requestId:last.requestId,ok:true,value:{kind:'bound',value:receipt}});
    expect(await finish).toEqual(receipt);
  });

  it('prevents crossing exact recovery and replacement-stream token scopes', async () => {
    const worker=new FakeWorker(),client=new ProjectFolderWorkerClient(worker.asWorker());
    const control=createProjectFolderControl(client);
    const token='a'.repeat(48),replacementId='folder-replacement-0123456789abcdef';
    const begin={action:'begin-replacement' as const,assetId:'old',replacementId,expectedRevision:'r1',sha256:'b'.repeat(64),bytes:17*1024*1024,mimeType:'audio/wav'};
    expect(await control.restoreStream('p1',begin)).toEqual({kind:'unavailable'});
    const started=control.restoreStream('p1',begin,true);
    const req=worker.postMessage.mock.calls[0]?.[0] as {requestId:string};
    worker.emit('message',{version:1,requestId:req.requestId,ok:true,value:{kind:'bound',value:{kind:'begun',token,revision:'r1',sha256:begin.sha256,bytes:begin.bytes,replacementId}}});
    expect(await started).toMatchObject({kind:'begun',token,replacementId});
    expect(await control.restoreStream('p1',{action:'finish',token})).toEqual({kind:'unavailable'});
    expect(await control.restoreStream('p1',{action:'abort',token})).toEqual({kind:'unavailable'});
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const finish=control.restoreStream('p1',{action:'finish',token},true);
    const last=worker.postMessage.mock.calls[1]?.[0] as {requestId:string};
    const receipt={kind:'imported',revision:'r1',sha256:begin.sha256,bytes:begin.bytes,replacementId};
    worker.emit('message',{version:1,requestId:last.requestId,ok:true,value:{kind:'bound',value:receipt}});
    expect(await finish).toEqual(receipt);
  });

  it('sends cooperative preview cancellation before waiting for ordinary shutdown', async () => {
    const worker=new FakeWorker(), dispose=vi.fn(async()=>{});
    const client=new ProjectFolderWorkerClient(worker.asWorker(),1000,dispose);
    const pending=client.request('p1','media.preview',{assetId:'large',mode:'stream'});
    const sent=worker.postMessage.mock.calls[0]?.[0] as {requestId:string};
    const closing=client.shutdown();
    expect(worker.postMessage.mock.calls[1]?.[0]).toEqual({kind:'cancel-preview-preparation'});
    worker.emit('message',{version:1,requestId:sent.requestId,ok:true,value:{kind:'bound',value:{kind:'unavailable'}}});
    await pending;
    await vi.waitFor(()=>expect(worker.postMessage).toHaveBeenCalledTimes(3));
    const shutdown=worker.postMessage.mock.calls[2]?.[0] as {requestId:string;operation:string};
    expect(shutdown.operation).toBe('shutdown');
    worker.emit('message',{version:1,requestId:shutdown.requestId,ok:true,value:{kind:'closed'}});
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('correlates responses and drains pending work before shutdown', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.read', {});
    const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
    const shutdown = client.shutdown();
    await expect(client.request('project-1', 'head.read', {})).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit('message', { version: 1, requestId: sent.requestId, ok: true, value: { revision: 'r1' } });
    await expect(pending).resolves.toMatchObject({ ok: true, value: { revision: 'r1' } });
    await Promise.resolve();
    const closing = worker.postMessage.mock.calls[1]?.[0] as { requestId: string; operation: string };
    expect(closing.operation).toBe('shutdown');
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit('message', { version: 1, requestId: closing.requestId, ok: true, value: { kind: 'closed' } });
    await shutdown;
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('reports an unknown outcome for all pending work if the worker exits', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.commit', {});
    worker.emit('exit', 1);
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.request('project-1', 'head.read', {})).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  });

  it('does not accept a reply for an unrelated request', async () => {
    const worker = new FakeWorker();
    const client = new ProjectFolderWorkerClient(worker.asWorker());
    const pending = client.request('project-1', 'head.read', {});
    worker.emit('message', { version: 1, requestId: 'other', ok: true, value: null });
    await expect(pending).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
    await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  });
});

it('uses legacy data only for explicitly unbound IDs, never after worker failure', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const legacyRead = vi.fn(() => undefined);
  const heads = { readHead: legacyRead, inspectHead: vi.fn(), commit: vi.fn(), purgeHead: vi.fn() } as unknown as ProjectHeadPort;
  const docs = { get: vi.fn(), put: vi.fn() } as unknown as ProjectDocumentPort;
  const ports = createProjectFolderPorts(client, heads, docs);

  const unbound = ports.heads.readHead('old-project');
  let sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: true, value: { kind: 'unbound' } });
  await expect(unbound).resolves.toBeUndefined();
  expect(legacyRead).toHaveBeenCalledOnce();

  const failed = ports.heads.readHead('folder-project');
  sent = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: false, code: 'operation-failed' });
  await expect(failed).rejects.toThrow('Project folder operation failed');
  expect(legacyRead).toHaveBeenCalledOnce();
  const shutdown = client.shutdown();
  const closing = worker.postMessage.mock.calls[2]?.[0] as { requestId: string; operation: string };
  expect(closing.operation).toBe('shutdown');
  worker.emit('message', { version: 1, requestId: closing.requestId, ok: true, value: { kind: 'closed' } });
  await shutdown;
});

it('cleans the main-owned preview scratch after confirmed worker termination', async () => {
  const worker = new FakeWorker();
  const dispose = vi.fn(async () => {
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
  const client = new ProjectFolderWorkerClient(worker.asWorker(), 1000, dispose);
  const closing = client.shutdown();
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: true, value: { kind: 'closed' } });
  await closing;
  expect(dispose).toHaveBeenCalledOnce();
});

it('terminates the owned worker when close acknowledgement times out', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker(), 20);
  await expect(client.shutdown()).rejects.toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('retains reported cleanup phases and terminates after a failed acknowledgement', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker(), 1000);
  const shutdown = client.shutdown();
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: false, code: 'shutdown-failed',
    failures: [{ projectId: 'p1', phase: 'folder' }, { phase: 'catalog' }] });
  const error = await shutdown.catch(value => value);
  expect(error).toBeInstanceOf(ProjectFolderWorkerOutcomeUnknownError);
  expect(error.failures).toEqual([{ projectId: 'p1', phase: 'folder' }, { phase: 'catalog' }]);
  expect(worker.terminate).toHaveBeenCalledOnce();
});


it('maps a late transactional legacy admission refusal to recovery', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const heads = { commit: vi.fn(() => { throw new ProjectFolderLegacyAdmissionError(); }) } as unknown as ProjectHeadPort;
  const ports = createProjectFolderPorts(client, heads, {} as ProjectDocumentPort);
  const pending = ports.heads.commit({ projectId: 'old-project' } as Parameters<ProjectHeadPort['commit']>[0]);
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: true, value: { kind: 'unbound' } });
  const error = await pending.catch(value => value);
  expect(error).toBeInstanceOf(ProjectFolderServiceError);
  expect(error.code).toBe('recovery');
});

it('keeps folder permanent deletion refusal typed and never falls back to legacy', async () => {
  const worker = new FakeWorker();
  const client = new ProjectFolderWorkerClient(worker.asWorker());
  const legacyPurge = vi.fn();
  const ports = createProjectFolderPorts(client, { purgeHead: legacyPurge } as unknown as ProjectHeadPort, {} as ProjectDocumentPort);
  const refused = ports.heads.purgeHead('folder', 'r1', 1);
  const sent = worker.postMessage.mock.calls[0]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: sent.requestId, ok: false, code: 'folder-purge-unsupported' });
  await expect(refused).rejects.toMatchObject({ name: 'ProjectFolderServiceError', code: 'folder-purge-unsupported' });
  expect(legacyPurge).not.toHaveBeenCalled();
  const legacy = ports.heads.purgeHead('legacy', null);
  const next = worker.postMessage.mock.calls[1]?.[0] as { requestId: string };
  worker.emit('message', { version: 1, requestId: next.requestId, ok: true, value: { kind: 'unbound' } });
  await expect(legacy).resolves.toBeUndefined();
  expect(legacyPurge).toHaveBeenCalledExactlyOnceWith('legacy', null, undefined);
});
