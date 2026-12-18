import { createHash, randomUUID } from 'node:crypto';
import { execFile, type ExecFileOptions } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { submitMasterRenderJob, deliverOrStatusFilmJob } from './film-render.js';
import {
  openSync,
  lstatSync,
  readdirSync,
  closeSync,
  writeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { it, expect } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { executeFilmRenderPipeline, type FilmWorkerJobSpec } from './film-render-worker.js';

function runNode(
  args: readonly string[],
  options: Omit<ExecFileOptions, 'encoding'>,
): Promise<{ pid: number; status: number; stdout: string; stderr: string }> {
  // Keep the worker's event loop available to acknowledge Vitest task updates.
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      args,
      { ...options, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : error.code;
        if (typeof status === 'number' && child.pid !== undefined)
          resolve({ pid: child.pid, status, stdout, stderr });
        else reject(error ?? new Error('Node subprocess did not report a PID'));
      },
    );
  });
}

it('allows Stop during the compiled workprint worker’s final MP4 scan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-stop-scan-'));
  const spec = job(root);
  const proof = join(spec.artifactsDir, 'contact-sheet.png');
  const publicationState = new Int32Array(new SharedArrayBuffer(4));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let worker: Worker | undefined;
  try {
    writeFileSync(spec.outputPath, 'prior-export');
    mkdirSync(spec.artifactsDir);
    writeFileSync(proof, 'prior-proof');
    // Pause on an actual read of the sealed MP4. The parent uses the same
    // atomic cancellation as runSpecInTerminableWorker while JS is blocked.
    worker = new Worker(
      `
      const fs=require('node:fs');
      const {workerData,parentPort}=require('node:worker_threads');
      const open=fs.openSync, read=fs.readSync;
      let sealed;
      fs.openSync=function(path,flags,...rest){
        const fd=open(path,flags,...rest);
        if(flags==='r' && String(path).includes('.joy-film-publish-') && String(path).endsWith('.mp4')) sealed=fd;
        return fd;
      };
      fs.readSync=function(fd,...rest){
        const count=read(fd,...rest);
        if(fd===sealed && count>0){
          sealed=undefined;
          parentPort.postMessage({type:'scanning'});
          if(Atomics.wait(workerData.gate,0,0,5000)==='timed-out') throw Error('parent did not respond');
        }
        return count;
      };
      require('node:module').syncBuiltinESMExports();
      import('${new URL('../../dist/commands/film-render-worker.js', import.meta.url).href}');
    `,
      { eval: true, workerData: { ...spec, publicationState, gate } },
    );
    let beforeStop: number | undefined;
    const active = worker;
    const terminal = await new Promise<unknown>((resolve, reject) => {
      active.on('error', reject);
      active.on('exit', (code) => reject(new Error('worker exited before reporting: ' + code)));
      active.on('message', (msg: { type: string }) => {
        // A cancelled attempt reads the same file again to prove ownership
        // before cleanup. Stop only on the first scan.
        if (msg.type === 'scanning' && beforeStop === undefined) {
          beforeStop = Atomics.compareExchange(publicationState, 0, 0, 2);
          if (beforeStop === 0) active.postMessage({ type: 'abort' });
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        }
        if (msg.type === 'failed' || msg.type === 'completed') resolve(msg);
      });
    });
    expect(beforeStop).toBe(0);
    expect(Atomics.load(publicationState, 0)).toBe(2);
    expect(terminal).toMatchObject({ type: 'failed', code: 'RENDER_CANCELLED' });
    expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
    expect(readFileSync(proof, 'utf8')).toBe('prior-proof');
  } finally {
    await worker?.terminate();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it.each(['scan', 'copy', 'qc-write'])(
  'reclaims verified MP4 and QC bytes after workprint interruption during %s',
  async (phase) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-stop-forced-'));
    const spec = job(root);
    const sqlitePath = join(root, 'project.sqlite');
    const proof = join(root, 'prior-proof.png');
    const channel = randomUUID();
    try {
      const store = new SqliteProjectHeadStore(sqlitePath);
      try {
        store.commit({
          projectId: spec.projectId,
          requestKey: 'seed',
          expectedRevision: null,
          bundle: spec.bundle,
          operationDigest: 'seed',
          policyDigest: 'test',
        });
      } finally {
        store.close();
      }
      writeFileSync(spec.outputPath, 'prior-export');
      writeFileSync(proof, 'prior-proof');
      const preload = join(root, 'stop.mjs');
      writeFileSync(
        preload,
        `
      import fs from 'node:fs';
      import {isMainThread,BroadcastChannel} from 'node:worker_threads';
      import {syncBuiltinESMExports} from 'node:module';
      if(!isMainThread){
        const open=fs.openSync,read=fs.readSync,write=fs.writeSync,writeFile=fs.writeFileSync;
        let sealed,qc;
        fs.openSync=function(path,flags,...rest){
          const fd=open(path,flags,...rest);
          if(flags==='${phase === 'scan' ? 'r' : 'wx'}' && String(path).includes('.joy-film-publish-') && String(path).endsWith('.mp4')) sealed=fd;
          if(flags==='wx' && String(path).endsWith('.png')) qc=fd;
          return fd;
        };
        fs.readSync=function(fd,...rest){
          const count=read(fd,...rest);
          if(${phase === 'scan'} && fd===sealed&&count>0){
            new BroadcastChannel('${channel}').postMessage(fs.fstatSync(fd).size);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
          }
          return count;
        };
        fs.writeSync=function(fd,buffer,offset,count,...args){
          if(${phase === 'copy'} && fd===sealed){
            const partial=write(fd,buffer,offset,Math.floor(count/2),...args);
            new BroadcastChannel('${channel}').postMessage(partial);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
            return partial;
          }
          return write(fd,buffer,offset,count,...args);
        };
        fs.writeFileSync=function(fd,bytes,...args){
          if(${phase === 'qc-write'} && fd===qc){
            const partial=write(fd,bytes,0,Math.floor(bytes.length/2));
            throw new Error('injected partial QC write bytes='+partial);
          }
          return writeFile(fd,bytes,...args);
        };
        syncBuiltinESMExports();
      }
    `,
      );
      const entry = join(root, 'cancel.mjs');
      writeFileSync(
        entry,
        `
      import {runWorkprintRender} from '${new URL('../../dist/commands/film-render.js', import.meta.url).href}';
      import {BroadcastChannel} from 'node:worker_threads';
      const channel=new BroadcastChannel('${channel}');
      const controller=new AbortController();
      channel.onmessage=event=>{console.log('bytes='+event.data);controller.abort();};
      try {await runWorkprintRender({...(${JSON.stringify({ sqlitePath, projectId: spec.projectId, outputPath: spec.outputPath, width: 320, height: 180 })}),abortSignal:controller.signal});}
      catch(error){console.log(error.code,error.message);}
      finally{channel.close();}
    `,
      );
      const child = await runNode(['--import', pathToFileURL(preload).href, entry], {
        cwd: root,
        windowsHide: true,
        timeout: 25000,
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          LOCALAPPDATA: root,
          APPDATA: root,
          TEMP: root,
          TMP: root,
        },
      });
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toMatch(/bytes=[1-9]\d*/);
      expect(child.stdout).toContain(
        phase === 'qc-write' ? 'injected partial QC write' : 'RENDER_CANCELLED',
      );
      expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
      expect(readFileSync(proof, 'utf8')).toBe('prior-proof');
      expect(
        readdirSync(root).filter(
          (name) => name.startsWith('.joy-film-') || name.startsWith('.joy-qc-'),
        ),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it('hashes and copies a 96 MiB export with bounded file buffers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-large-file-'));
  try {
    const child = await runNode(
      [
        '--input-type=module',
        '-e',
        `
      import {openSync,closeSync,writeFileSync,fstatSync} from 'node:fs';
      import {createHash} from 'node:crypto';
      import {hashFilmFile} from '${new URL('../../dist/commands/film-render-qc.js', import.meta.url).href}';
      const chunk=Buffer.alloc(1024*1024,23);
      const hash=createHash('sha256');
      const source=openSync('source.mp4','wx');
      for(let i=0;i<96;i++){chunk[0]=i;writeFileSync(source,chunk);hash.update(chunk);}
      writeFileSync(source,Buffer.from('tail'));
      hash.update('tail');
      closeSync(source);
      const expected=hash.digest('hex');
      const dest=openSync('copy.mp4','wx');
      let peak=0;
      const start=process.memoryUsage().arrayBuffers;
      const sample=()=>{peak=Math.max(peak,process.memoryUsage().arrayBuffers-start);};
      const a=hashFilmFile('source.mp4',{copyFd:dest,checkBudget:sample});
      if(fstatSync(dest).size!==96*1024*1024+4) throw Error('short copy');
      closeSync(dest);
      const b=hashFilmFile('copy.mp4',{checkBudget:sample});
      if(a.sha256!==expected||b.sha256!==expected||a.identity===b.identity) throw Error('invalid digest or identity');
      console.log(peak);
    `,
      ],
      { cwd: root, windowsHide: true, timeout: 25000 },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(Number(child.stdout)).toBeGreaterThan(0);
    expect(Number(child.stdout)).toBeLessThan(8 * 1024 * 1024);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

function job(root: string): FilmWorkerJobSpec {
  const projectId = 'publish';
  const project = createEmptyEditorProject({
    projectId,
    title: projectId,
    now: '2026-01-01T00:00:00Z',
    width: 320,
    height: 180,
    fps: 10,
    durationUs: 1_000_000,
  });
  return {
    projectId,
    runId: 'publish',
    expectedRevision: 'seed',
    preset: 'workprint',
    quality: 'standard',
    outputPath: join(root, 'edit.mp4'),
    stageDir: join(root, 'stage'),
    artifactsDir: join(root, 'proof'),
    artifactPrefix: '',
    width: 320,
    height: 180,
    deadlineMs: 15000,
    bundle: { ...project, lookInstances: emptyLookInstancesDocument(projectId) },
  };
}

it.each([
  'crash',
  'throw',
  'changed',
  'cancel',
  'evidence',
  'prepared',
  'legacy-prepared',
  'reused-prepared',
  'legacy-published',
  'claim-exit',
  'pre-prepare',
  'partial-substitution',
  'missing-seal',
  'missing-seal-live',
  'missing-seal-unknown',
  'replaced-seal',
  'substituted',
  'queued-cancel',
  'queued-timeout',
])(
  'fences and reconciles master publication at the SQLite boundary (%s)',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-master-crash-'));
    const sqlitePath = join(root, 'master.sqlite');
    const jobId = 'film-' + randomUUID().replace(/-/g, '').slice(0, 16);
    const spec = {
      ...job(root),
      preset: 'master',
      jobId,
      runId: jobId,
      sqlitePath,
      stageDir: join(mode.startsWith('queued') ? root : tmpdir(), '.joy-film-stage-' + jobId),
    };
    const specPath = join(root, 'spec.json');
    try {
      await expect(deliverOrStatusFilmJob({ sqlitePath, jobId })).rejects.toThrow(/not found/);
      writeFileSync(spec.outputPath, 'prior-export');
      writeFileSync(specPath, JSON.stringify(spec));
      const seed = new DatabaseSync(sqlitePath);
      try {
        seed
          .prepare(
            `INSERT INTO local_film_jobs (job_id, project_id, revision, preset, request_digest, status, spec_path, output_path, job_deadline_at, created_at, updated_at)
      VALUES (?, 'publish', 'seed', 'master', 'digest', 'queued', ?, ?, ?, ?, ?)`,
          )
          .run(jobId, specPath, spec.outputPath, Date.now() + 30000, Date.now(), Date.now());
      } finally {
        seed.close();
      }
      if (mode === 'queued-cancel' || mode === 'queued-timeout') {
        mkdirSync(spec.stageDir);
        const sentinel = join(spec.stageDir, 'encoded.mp4');
        writeFileSync(sentinel, 'unrelated data');
        if (mode === 'queued-timeout') {
          const db = new DatabaseSync(sqlitePath);
          try {
            db.exec('UPDATE local_film_jobs SET job_deadline_at=0');
          } finally {
            db.close();
          }
          await expect(
            deliverOrStatusFilmJob({ sqlitePath, jobId, deliver: true }),
          ).rejects.toMatchObject({ code: 'RENDER_TIMEOUT' });
        } else
          expect(await deliverOrStatusFilmJob({ sqlitePath, jobId, cancel: true })).toMatchObject({
            status: 'cancelled',
          });
        expect(readFileSync(sentinel, 'utf8')).toBe('unrelated data');
        expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
        return;
      }
      const preRenameExit =
        mode === 'prepared' ||
        mode === 'legacy-prepared' ||
        mode === 'reused-prepared' ||
        mode === 'substituted' ||
        mode.startsWith('missing-seal') ||
        mode === 'replaced-seal';
      // Interrupt the real worker immediately after prepare or after rename.
      const child = await runNode(
        [
          '--input-type=module',
          '-e',
          `
      import { DatabaseSync } from 'node:sqlite';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { readFileSync } from 'node:fs';
      import { runFilmWorkerSubcommand, deliverOrStatusFilmJob } from '${new URL('../../dist/commands/film-render.js', import.meta.url).href}';
      const orig = DatabaseSync.prototype.exec;
      if(${mode === 'pre-prepare' || mode === 'partial-substitution'}){
        const open=fs.openSync,write=fs.writeSync;
        let target;
        fs.openSync=function(path,flags,...rest){
          const fd=open(path,flags,...rest);
          if(flags==='wx' && String(path).includes('.joy-film-publish-')) target=fd;
          return fd;
        };
        fs.writeSync=function(fd,buffer,offset,count,...args){
          if(fd===target){
            const partial=write(fd,buffer,offset,Math.floor(count/2),...args);
            console.error('PRE_PREPARE_EXIT bytes='+partial);
            process.exit(84);
          }
          return write(fd,buffer,offset,count,...args);
        };
        syncBuiltinESMExports();
      }
      DatabaseSync.prototype.exec = function(sql) {
        if (${mode === 'claim-exit'} && /^COMMIT/i.test(sql.trim()) && this.prepare("SELECT 1 FROM local_film_jobs WHERE status='running'").get()) {
          orig.call(this,sql);
          process.exit(85);
        }
        if (${mode === 'cancel' || preRenameExit} && /^COMMIT/i.test(sql.trim()) && this.prepare("SELECT 1 FROM local_film_jobs WHERE status='running' AND receipt_json IS NOT NULL").get()) {
          DatabaseSync.prototype.exec = orig;
          orig.call(this,sql);
          if (${preRenameExit}) {
            console.error('PRE_RENAME_EXIT');
            process.exit(83);
          }
          console.error('PRE_RENAME_CANCEL');
          void deliverOrStatusFilmJob(${JSON.stringify({ sqlitePath, jobId, cancel: true })});
          return;
        }
        if (/^COMMIT/i.test(sql.trim()) && readFileSync(${JSON.stringify(spec.outputPath)}).subarray(4,8).toString()==='ftyp') {
          DatabaseSync.prototype.exec = orig;
          console.error('POST_RENAME_FAULT');
          if (${mode === 'throw'}) throw new Error('injected COMMIT failure');
          process.exit(83);
        }
        return orig.call(this,sql);
      };
      process.exitCode = await runFilmWorkerSubcommand(['--spec',${JSON.stringify(specPath)}],{});
    `,
        ],
        {
          windowsHide: true,
          timeout: 20000,
          env: {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            APPDATA: root,
            LOCALAPPDATA: root,
            TEMP: tmpdir(),
            TMP: tmpdir(),
          },
        },
      );
      if (mode === 'claim-exit' || mode === 'legacy-prepared' || mode === 'reused-prepared') {
        expect(child.status, child.stderr).toBe(mode === 'claim-exit' ? 85 : 83);
        const state = new DatabaseSync(sqlitePath);
        const preserved = new Map<string, Buffer>();
        const nextId = 'film-' + randomUUID().replace(/-/g, '').slice(0, 16);
        const nextSpec = join(root, 'second.json');
        const second = {
          ...spec,
          jobId: nextId,
          runId: nextId,
          stageDir: join(tmpdir(), '.joy-film-stage-' + nextId),
          outputPath: join(root, 'second.mp4'),
        };
        writeFileSync(nextSpec, JSON.stringify(second));
        try {
          const owner = state
            .prepare('SELECT worker_pid,worker_spawned_at_ms,status FROM local_film_jobs')
            .get();
          expect(owner).toMatchObject({
            worker_pid: child.pid,
            status: 'running',
            worker_spawned_at_ms: expect.any(Number),
          });
          if (mode === 'legacy-prepared' || mode === 'reused-prepared') {
            const pending = String(
              state.prepare('SELECT pending_path FROM film_publication_witnesses').get()
                ?.pending_path,
            );
            const receipt = JSON.parse(
              String(state.prepare('SELECT receipt_json FROM local_film_jobs').get()?.receipt_json),
            ) as { contactSheetPath: string };
            for (const path of [
              pending,
              receipt.contactSheetPath,
              join(spec.stageDir, 'encoded.mp4'),
            ])
              preserved.set(path, readFileSync(path));
            if (mode === 'reused-prepared')
              state
                .prepare('UPDATE local_film_jobs SET worker_pid=?,worker_spawned_at_ms=1')
                .run(process.pid);
            else state.exec('UPDATE local_film_jobs SET worker_pid=NULL,worker_spawned_at_ms=NULL');
            expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
              status: 'running',
            });
            state.exec('UPDATE local_film_jobs SET job_deadline_at=0');
          }
          state.exec(`INSERT INTO local_film_jobs(job_id,project_id,revision,preset,request_digest,status,spec_path,output_path,job_deadline_at,created_at,updated_at)
            SELECT 'legacy-null',project_id,revision,preset,'legacy-null','running',spec_path,output_path,0,created_at,updated_at FROM local_film_jobs`);
          if (mode === 'reused-prepared') {
            // A PID that now belongs to this test process says nothing about the old worker.
            state
              .prepare(
                "UPDATE local_film_jobs SET worker_pid=?,worker_spawned_at_ms=1 WHERE job_id='legacy-null'",
              )
              .run(process.pid);
            expect(
              await deliverOrStatusFilmJob({ sqlitePath, jobId: 'legacy-null' }),
            ).toMatchObject({ status: 'failed', errorCode: 'RENDER_TIMEOUT' });
          }
          state
            .prepare(
              `INSERT INTO local_film_jobs (job_id, project_id, revision, preset, request_digest, status, spec_path, output_path, job_deadline_at, created_at, updated_at)
            VALUES (?, 'publish', 'seed', 'master','second','queued',?,?,?,?,?)`,
            )
            .run(nextId, nextSpec, second.outputPath, Date.now() + 15000, Date.now(), Date.now());
        } finally {
          state.close();
        }
        const next = await runNode(
          [
            '--input-type=module',
            '-e',
            `
          import {runFilmWorkerSubcommand} from '${new URL('../../dist/commands/film-render.js', import.meta.url).href}';
          process.exitCode=await runFilmWorkerSubcommand(['--spec',${JSON.stringify(nextSpec)}],{});
        `,
          ],
          {
            cwd: root,
            windowsHide: true,
            timeout: 18000,
            env: {
              ...process.env,
              HOME: root,
              USERPROFILE: root,
              LOCALAPPDATA: root,
              APPDATA: root,
              TEMP: tmpdir(),
              TMP: tmpdir(),
            },
          },
        );
        expect(next.status, next.stderr).toBe(0);
        expect(await deliverOrStatusFilmJob({ sqlitePath, jobId: 'legacy-null' })).toMatchObject({
          status: 'failed',
          errorCode: 'RENDER_TIMEOUT',
        });
        expect(await deliverOrStatusFilmJob({ sqlitePath, jobId: nextId })).toMatchObject({
          status: 'completed',
        });
        expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
          status: 'failed',
          errorCode: mode === 'claim-exit' ? 'WORKER_EXITED' : 'RENDER_TIMEOUT',
        });
        for (const [path, bytes] of preserved) expect(readFileSync(path)).toEqual(bytes);
        expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
        if (mode === 'reused-prepared') {
          // The original child exited before publication. Simulate the later
          // observation that its previously inconclusive PID is now dead.
          const state = new DatabaseSync(sqlitePath);
          try {
            state
              .prepare('UPDATE local_film_jobs SET worker_pid=? WHERE job_id=?')
              .run(child.pid, jobId);
          } finally {
            state.close();
          }
          expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
            status: 'failed',
            errorCode: 'RENDER_TIMEOUT',
          });
          for (const path of preserved.keys()) expect(existsSync(path), path).toBe(false);
          expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
        }
        return;
      }
      if (mode === 'pre-prepare' || mode === 'partial-substitution') {
        expect(child.status, child.stderr).toBe(84);
        expect(child.stderr).toMatch(/PRE_PREPARE_EXIT bytes=[1-9]\d*/);
        const dir = join(
          root,
          readdirSync(root).find((name) => name.startsWith('.joy-film-publish-'))!,
        );
        const path = join(dir, readdirSync(dir)[0]!);
        expect(lstatSync(path).size).toBeGreaterThan(0);
        if (mode === 'partial-substitution') {
          renameSync(path, join(root, 'swapped-away'));
          writeFileSync(path, 'other');
        }
        await expect(
          deliverOrStatusFilmJob({ sqlitePath, jobId, deliver: true }),
        ).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        const state = new DatabaseSync(sqlitePath);
        try {
          expect(
            state.prepare('SELECT status,error_code,receipt_json FROM local_film_jobs').get(),
          ).toMatchObject({ status: 'failed', error_code: 'WORKER_EXITED', receipt_json: null });
        } finally {
          state.close();
        }
        expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
          status: 'failed',
          errorCode: 'WORKER_EXITED',
        });
        if (mode === 'partial-substitution') expect(readFileSync(path, 'utf8')).toBe('other');
        else expect(existsSync(dir)).toBe(false);
        expect(existsSync(spec.stageDir)).toBe(false);
        expect(readdirSync(root).filter((name) => name.startsWith('proof-'))).toEqual([]);
        expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
        return;
      }
      expect(child.stderr).toContain(
        preRenameExit
          ? 'PRE_RENAME_EXIT'
          : mode === 'cancel'
            ? 'PRE_RENAME_CANCEL'
            : 'POST_RENAME_FAULT',
      );
      expect(child.status, child.stderr).toBe(mode === 'throw' ? 0 : mode === 'cancel' ? 1 : 83);
      const sha = createHash('sha256').update(readFileSync(spec.outputPath)).digest('hex');
      if (mode === 'changed') writeFileSync(spec.outputPath, 'user-replacement');
      const db = new DatabaseSync(sqlitePath);
      try {
        if (mode === 'legacy-published')
          db.exec(
            'UPDATE local_film_jobs SET worker_pid=NULL,worker_spawned_at_ms=NULL,job_deadline_at=0',
          );
        if (preRenameExit) expect(existsSync(join(spec.stageDir, 'encoded.mp4'))).toBe(true);
        const pendingPath = String(
          db.prepare('SELECT pending_path FROM film_publication_witnesses').get()?.pending_path,
        );
        const contact = String(
          (
            JSON.parse(
              String(db.prepare('SELECT receipt_json FROM local_film_jobs').get()?.receipt_json),
            ) as { contactSheetPath: string }
          ).contactSheetPath,
        );
        if (preRenameExit) {
          expect(lstatSync(pendingPath).size).toBeGreaterThan(0);
          expect(lstatSync(contact).size).toBeGreaterThan(0);
        }
        if (mode === 'replaced-seal') {
          const bytes = readFileSync(pendingPath);
          renameSync(pendingPath, join(root, 'moved-copy.mp4'));
          writeFileSync(pendingPath, bytes);
          expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
            status: 'failed',
            errorCode: 'RENDER_PUBLICATION_UNVERIFIED',
          });
          expect(readFileSync(pendingPath)).toEqual(bytes);
          expect(lstatSync(contact).size).toBeGreaterThan(0);
          expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
          return;
        }
        if (mode.startsWith('missing-seal')) {
          const pending = String(
            db.prepare('SELECT pending_path FROM film_publication_witnesses').get()?.pending_path,
          );
          const intermediate = join(spec.stageDir, 'encoded.mp4');
          const rendered = readFileSync(intermediate);
          if (mode !== 'missing-seal')
            db.prepare('UPDATE local_film_jobs SET worker_pid=?,job_deadline_at=?').run(
              mode === 'missing-seal-live' ? process.pid : null,
              Date.now() + 60_000,
            );
          const priorId = lstatSync(spec.outputPath, { bigint: true }).ino;
          const identical = readFileSync(pending);
          writeFileSync(spec.outputPath, identical);
          renameSync(pending, join(root, 'removed-seal.mp4'));
          expect(await deliverOrStatusFilmJob({ sqlitePath, jobId })).toMatchObject({
            status: 'failed',
            errorCode: 'RENDER_PUBLICATION_UNVERIFIED',
          });
          expect(db.prepare('SELECT 1 FROM film_render_receipts').get()).toBeUndefined();
          expect(lstatSync(spec.outputPath, { bigint: true }).ino).toBe(priorId);
          expect(readFileSync(spec.outputPath)).toEqual(identical);
          expect(lstatSync(contact).size).toBeGreaterThan(0);
          if (mode === 'missing-seal') expect(existsSync(spec.stageDir)).toBe(false);
          else expect(readFileSync(intermediate)).toEqual(rendered);
          return;
        }
        if (mode === 'substituted') {
          writeFileSync(contact, 'unrelated QC');
          writeFileSync(join(dirname(pendingPath), 'unrelated.txt'), 'unrelated');
          renameSync(spec.stageDir, join(root, 'moved-stage'));
          mkdirSync(spec.stageDir);
          writeFileSync(join(spec.stageDir, 'encoded.mp4'), 'unrelated data');
        }
        if (mode === 'evidence') {
          const prepared = db.prepare('SELECT receipt_json FROM local_film_jobs').get();
          const receipt = JSON.parse(String(prepared?.receipt_json)) as {
            contactSheetPath: string;
          };
          writeFileSync(receipt.contactSheetPath, 'tampered');
        }
        const result = await deliverOrStatusFilmJob({
          sqlitePath,
          jobId,
          cancel: !preRenameExit,
        });
        const cached = db
          .prepare('SELECT receipt_json FROM film_render_receipts WHERE request_digest = ?')
          .get('digest');
        if (preRenameExit) {
          expect(result).toMatchObject({ status: 'failed', errorCode: 'WORKER_EXITED' });
          expect(existsSync(pendingPath)).toBe(false);
          if (mode === 'substituted') {
            expect(readFileSync(contact, 'utf8')).toBe('unrelated QC');
            expect(readFileSync(join(dirname(pendingPath), 'unrelated.txt'), 'utf8')).toBe(
              'unrelated',
            );
            expect(readFileSync(join(spec.stageDir, 'encoded.mp4'), 'utf8')).toBe('unrelated data');
          } else {
            expect(existsSync(dirname(pendingPath))).toBe(false);
            expect(existsSync(dirname(contact))).toBe(false);
            expect(existsSync(spec.stageDir)).toBe(false);
          }
          expect(cached).toBeUndefined();
          expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
          await expect(
            deliverOrStatusFilmJob({ sqlitePath, jobId, deliver: true }),
          ).rejects.toMatchObject({ code: 'WORKER_EXITED' });
        } else if (mode === 'cancel') {
          expect(existsSync(dirname(pendingPath))).toBe(false);
          expect(existsSync(dirname(contact))).toBe(false);
          expect(result).toMatchObject({ status: 'cancelled' });
          expect(cached).toBeUndefined();
          expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
        } else if (mode === 'changed' || mode === 'evidence') {
          expect(existsSync(contact)).toBe(true);
          expect(result).toMatchObject({
            status: 'failed',
            errorCode: 'RENDER_PUBLICATION_UNVERIFIED',
          });
          expect(cached).toBeUndefined();
          if (mode === 'changed')
            expect(readFileSync(spec.outputPath, 'utf8')).toBe('user-replacement');
          else
            expect(createHash('sha256').update(readFileSync(spec.outputPath)).digest('hex')).toBe(
              sha,
            );
        } else {
          expect(existsSync(dirname(pendingPath))).toBe(false);
          expect(lstatSync(contact).size).toBeGreaterThan(0);
          expect(result).toMatchObject({ status: 'completed', outputSha256: sha });
          expect(JSON.parse(String(cached?.receipt_json))).toEqual(result);
          expect(await deliverOrStatusFilmJob({ sqlitePath, jobId, deliver: true })).toEqual(
            result,
          );
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(spec.stageDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.each(['empty', 'populated'])('rejects a preexisting %s stage before rendering', async (mode) => {
  const root = mkdtempSync(join(tmpdir(), 'joy-preexisting-'));
  const spec = job(root);
  const stage = spec.stageDir!;
  try {
    mkdirSync(stage);
    if (mode === 'populated') writeFileSync(join(stage, 'encoded.mp4'), 'unrelated');
    const before = lstatSync(stage, { bigint: true });
    let claimed = false;
    await expect(
      executeFilmRenderPipeline(spec, {
        onStageDir: () => {
          claimed = true;
        },
      }),
    ).rejects.toThrow(/RENDER_STAGE_EXISTS|EEXIST/);
    expect(claimed).toBe(false);
    expect(lstatSync(stage, { bigint: true })).toMatchObject({
      ino: before.ino,
      mode: before.mode,
      ctimeNs: before.ctimeNs,
    });
    if (mode === 'populated')
      expect(readFileSync(join(stage, 'encoded.mp4'), 'utf8')).toBe('unrelated');
    else expect(readdirSync(stage)).toEqual([]);
    expect(existsSync(spec.outputPath)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['overwrite', 'replace', 'late-write', 'swap-stage', 'swap-copy'])(
  'protects verified publication from encoder file %s',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-encoder-tamper-'));
    const spec = job(root);
    const encoded = join(spec.stageDir!, 'encoded.mp4');
    try {
      writeFileSync(spec.outputPath, 'prior-export');
      const render = executeFilmRenderPipeline(spec, {
        publish: (_, commit, pending) => {
          expect(dirname(dirname(pending))).toBe(dirname(spec.outputPath));
          expect(lstatSync(pending).dev).toBe(lstatSync(spec.outputPath).dev);
          if (mode === 'swap-stage') {
            renameSync(spec.stageDir!, join(root, 'moved'));
            mkdirSync(spec.stageDir!);
            writeFileSync(encoded, 'unrelated');
          }
          if (mode === 'swap-copy') writeFileSync(pending, 'modified');
          if (mode === 'replace') {
            const bytes = readFileSync(encoded);
            renameSync(encoded, join(root, 'other.mp4'));
            writeFileSync(encoded, bytes);
          } else if (mode === 'overwrite') writeFileSync(encoded, 'modified');
          if (mode === 'late-write') {
            const fd = openSync(encoded, 'r+');
            try {
              commit();
              writeSync(fd, Buffer.from('modified'), 0, 8, 0);
            } finally {
              closeSync(fd);
            }
          } else commit();
        },
      });
      if (mode === 'late-write') {
        const result = await render;
        expect(createHash('sha256').update(readFileSync(spec.outputPath)).digest('hex')).toBe(
          result.sha256,
        );
      } else {
        await expect(render).rejects.toThrow('RENDER_STAGE_CHANGED');
        expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
        if (mode === 'swap-stage') expect(readFileSync(encoded, 'utf8')).toBe('unrelated');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it.each(['swapped', 'occupied'])(
  'preserves existing evidence when the QC directory is %s',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-qc-substitution-'));
    const spec = job(root);
    let sentinel = '';
    try {
      writeFileSync(spec.outputPath, 'prior-export');
      const render = executeFilmRenderPipeline(spec, {
        onStageDir(dir) {
          if (!dir.startsWith(spec.artifactsDir + '-')) return;
          if (mode === 'swapped') {
            renameSync(dir, join(root, 'original-evidence'));
            mkdirSync(dir);
          }
          sentinel = join(dir, 'contact-sheet.png');
          writeFileSync(sentinel, 'unrelated evidence');
        },
      });
      await expect(render).rejects.toThrow(mode === 'swapped' ? /RENDER_STAGE_CHANGED/ : /EEXIST/);
      expect(readFileSync(sentinel, 'utf8')).toBe('unrelated evidence');
      expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
      if (mode === 'swapped') expect(readdirSync(dirname(sentinel))).toEqual(['contact-sheet.png']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it('retains unrelated files in owned output-side stage and QC directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-retain-'));
  const spec = job(root);
  const sentinels: string[] = [];
  try {
    await expect(
      executeFilmRenderPipeline(spec, {
        onStageDir(dir) {
          const file = join(dir, 'unrelated');
          writeFileSync(file, 'owner');
          sentinels.push(file);
        },
        publish() {
          throw new Error('injected failure');
        },
      }),
    ).rejects.toThrow('injected failure');
    expect(sentinels.length).toBeGreaterThanOrEqual(2);
    for (const file of sentinels) expect(readFileSync(file, 'utf8')).toBe('owner');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('checks the absolute master deadline after entering the publication fence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-absolute-deadline-'));
  const spec = job(root);
  const now = Date.now;
  const absoluteDeadlineAt = now() + 30_000;
  let enteredFence = false;
  try {
    writeFileSync(spec.outputPath, 'prior-export');
    await expect(
      executeFilmRenderPipeline(
        { ...spec, deadlineMs: 60_000 },
        {
          absoluteDeadlineAt,
          publish: (_result, commit) => {
            commit(() => {
              enteredFence = true;
              Date.now = () => absoluteDeadlineAt;
            });
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'RENDER_TIMEOUT' });
    expect(enteredFence).toBe(true);
    expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
  } finally {
    Date.now = now;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('keeps existing exports and QC evidence intact across failures and cancellation, then publishes a verified replacement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-publish-'));
  const spec = job(root);
  try {
    mkdirSync(spec.artifactsDir);
    const proof = join(spec.artifactsDir, 'contact-sheet.png');
    writeFileSync(proof, 'prior-proof');
    writeFileSync(spec.outputPath, 'prior-export');
    const unchanged = () => {
      expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
      expect(readFileSync(proof, 'utf8')).toBe('prior-proof');
      // The untrusted test output parent retains nonempty failed attempts.
      rmSync(spec.stageDir!, { recursive: true, force: true });
    };
    await expect(
      executeFilmRenderPipeline({ ...spec, simulateWriteErrorCode: 'ENOSPC' }),
    ).rejects.toThrow('ENOSPC');
    unchanged();
    const controller = new AbortController();
    await expect(
      executeFilmRenderPipeline(spec, {
        signal: controller.signal,
        onStageDir: () => controller.abort(),
      }),
    ).rejects.toThrow('RENDER_CANCELLED');
    unchanged();
    // Remove only this attempt's staged file after QC to cause a real filesystem rename failure.
    await expect(
      executeFilmRenderPipeline(spec, {
        publish: (_result, commit) => {
          expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
          rmSync(join(spec.stageDir!, 'encoded.mp4'));
          commit();
        },
      }),
    ).rejects.toThrow(/ENOENT/);
    unchanged();
    const result = await executeFilmRenderPipeline(spec);
    expect(createHash('sha256').update(readFileSync(spec.outputPath)).digest('hex')).toBe(
      result.sha256,
    );
    expect(existsSync(result.contactSheetPath)).toBe(true);
    expect(readFileSync(proof, 'utf8')).toBe('prior-proof');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it.each(['missing-child', 'mismatched-roots'])(
  'rejects unresolved active composition timing (%s)',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-missing-child-'));
    const spec = job(root);
    const { visual, timeline } = spec.bundle;
    const parent = visual.compositions[visual.rootCompositionId]!;
    try {
      const conflicting = {
        ...spec,
        bundle: {
          ...spec.bundle,
          ...(mode === 'missing-child'
            ? {
                visual: {
                  ...visual,
                  universalTimeline: {
                    schemaVersion: 1 as const,
                    items: [
                      {
                        id: 'placed-child',
                        compositionId: parent.id,
                        trackId: parent.tracks[0]!.id,
                        elementKind: 'composition' as const,
                        source: { kind: 'composition' as const, id: 'missing-child' },
                        startUs: 500000,
                        durationUs: 500000,
                        withinTrackOrder: 0,
                      },
                    ],
                  },
                },
              }
            : {
                timeline: {
                  ...timeline,
                  rootCompositionId: 'different',
                  compositions: {
                    ...timeline.compositions,
                    different: {
                      ...timeline.compositions[timeline.rootCompositionId]!,
                      id: 'different',
                    },
                  },
                },
              }),
        },
      };
      if (mode === 'missing-child')
        await executeFilmRenderPipeline({
          ...conflicting,
          stageDir: join(root, 'intro'),
          endSec: 0.4,
        });
      writeFileSync(spec.outputPath, 'prior-export');
      await expect(executeFilmRenderPipeline(conflicting)).rejects.toThrow(
        mode === 'missing-child'
          ? /MEDIA_MISSING_COMPOSITION.*missing-child/
          : /MEDIA_ROOT_COMPOSITION_MISMATCH/,
      );
      expect(readFileSync(spec.outputPath, 'utf8')).toBe('prior-export');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it('rejects an active nested movie instead of publishing a black workprint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-nested-movie-'));
  const spec = job(root);
  try {
    const { visual } = spec.bundle;
    const parent = visual.compositions[visual.rootCompositionId]!;
    const track = parent.tracks[0]!;
    const nested: FilmWorkerJobSpec = {
      ...spec,
      bundle: {
        ...spec.bundle,
        visual: {
          ...visual,
          assets: { movie: { id: 'movie', kind: 'video', displayName: 'nested video' } },
          compositions: {
            [parent.id]: {
              ...parent,
              tracks: [
                {
                  ...track,
                  clips: [
                    {
                      id: 'place',
                      kind: 'composition',
                      compositionId: 'child',
                      startUs: 500000,
                      durationUs: 500000,
                      childOffsetUs: 200000,
                    },
                  ],
                },
              ],
            },
            child: {
              ...parent,
              id: 'child',
              tracks: [
                {
                  ...track,
                  id: 'child-video',
                  clips: [
                    {
                      id: 'leaf',
                      kind: 'video',
                      assetId: 'movie',
                      startUs: 200000,
                      durationUs: 500000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    };
    const intro = await executeFilmRenderPipeline({
      ...nested,
      stageDir: join(root, 'intro-stage'),
      endSec: 0.4,
    });
    await expect(executeFilmRenderPipeline(nested)).rejects.toThrow(
      'MEDIA_NESTED_VIDEO_UNSUPPORTED',
    );
    const sqlitePath = join(root, 'master.sqlite');
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      store.commit({
        projectId: spec.projectId,
        requestKey: 'seed',
        expectedRevision: null,
        bundle: nested.bundle,
        operationDigest: 'seed',
        policyDigest: 'test',
      });
    } finally {
      store.close();
    }
    const master = await submitMasterRenderJob({
      sqlitePath,
      projectId: spec.projectId,
      outputPath: spec.outputPath,
    });
    await expect(
      deliverOrStatusFilmJob({ sqlitePath, jobId: master.jobId, deliver: true, maxWaitMs: 20000 }),
    ).rejects.toThrow('MEDIA_NESTED_VIDEO_UNSUPPORTED');
    expect(createHash('sha256').update(readFileSync(spec.outputPath)).digest('hex')).toBe(
      intro.sha256,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
