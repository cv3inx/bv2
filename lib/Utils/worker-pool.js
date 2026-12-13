import { Worker } from 'worker_threads';
import { cpus } from 'os';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const POOL_SIZE = Math.max(2, Math.floor((cpus().length || 4) / 2));
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

class WorkerPool {
    #workers = new Set();
    #queue = [];
    #jobs = new Map();
    #busy = new Map();
    #nextId = 1;
    #destroyed = false;

    constructor(workerPath, size = POOL_SIZE) {
        this.workerPath = workerPath;
        for (let i = 0; i < size; i++) this.#spawn();
    }

    #spawn() {
        if (this.#destroyed) return;
        const worker = new Worker(this.workerPath);
        this.#workers.add(worker);
        worker.on('message', ({ id, result, error }) => {
            const job = this.#jobs.get(id);
            if (!job || job.worker !== worker) return;
            this.#jobs.delete(id);
            this.#busy.delete(worker);
            if (error) job.reject(new Error(error));
            else job.resolve(result);
            this.#drain();
        });
        worker.on('error', error => this.#failWorker(worker, error));
        worker.on('exit', code => {
            if (code !== 0 && !this.#destroyed) this.#failWorker(worker, new Error(`Crypto worker exited with code ${code}`));
            else this.#workers.delete(worker);
        });
    }

    #failWorker(worker, error) {
        if (!this.#workers.delete(worker)) return;
        this.#busy.delete(worker);
        for (const [id, job] of this.#jobs) {
            if (job.worker !== worker) continue;
            this.#jobs.delete(id);
            job.reject(error);
        }
        try { worker.terminate(); } catch { }
        if (!this.#destroyed) this.#spawn();
        this.#drain();
    }

    run(task) {
        if (this.#destroyed) return Promise.reject(new Error('WorkerPool destroyed'));
        return new Promise((resolve, reject) => {
            const id = this.#nextId++;
            this.#queue.push({ id, task, resolve, reject });
            this.#drain();
        });
    }

    #drain() {
        if (this.#destroyed) return;
        for (const worker of this.#workers) {
            if (this.#busy.has(worker)) continue;
            const next = this.#queue.shift();
            if (!next) return;
            this.#busy.set(worker, next.id);
            this.#jobs.set(next.id, { ...next, worker });
            try {
                worker.postMessage({ id: next.id, task: next.task });
            }
            catch (error) {
                this.#jobs.delete(next.id);
                next.reject(error);
                this.#failWorker(worker, error);
            }
        }
    }

    async destroy() {
        if (this.#destroyed) return;
        this.#destroyed = true;
        const error = new Error('WorkerPool destroyed');
        for (const job of this.#queue.splice(0)) job.reject(error);
        for (const job of this.#jobs.values()) job.reject(error);
        this.#jobs.clear();
        this.#busy.clear();
        const workers = [...this.#workers];
        this.#workers.clear();
        await Promise.all(workers.map(worker => {
            try { return worker.terminate(); } catch { return undefined; }
        }));
    }
}

let defaultPool = null;
export const getCryptoPool = () => {
    if (!defaultPool) {
        defaultPool = new WorkerPool(join(__dirname, 'crypto-worker.js'));
    }
    return defaultPool;
};

export { WorkerPool, POOL_SIZE };
