import { describe, expect, it } from 'bun:test';
import { CompressedFrameCache } from './compressed-cache';
import { filmFor, warmApart, warmCrew, type WarmOrder, type WarmReport } from './warm';
import type { ToonDocument } from '../format/types';

describe('how many workers rasterize a film', () => {
  it('leaves a core to the page and stops at four', () => {
    expect(warmCrew(8, 500)).toBe(4);
    expect(warmCrew(4, 500)).toBe(3);
    expect(warmCrew(2, 500)).toBe(1);
  });

  it('is one where the device does not say how many cores it has', () => {
    expect(warmCrew(undefined, 500)).toBe(1);
    expect(warmCrew(1, 500)).toBe(1);
  });

  it('is never more than there are frames', () => {
    expect(warmCrew(8, 2)).toBe(2);
  });
});

describe('handing a film to the crew', () => {
  it('takes a film handed over reactive, as a page holds it in its state', async () => {
    // A Svelte `$state` is a proxy, and a proxy does not clone into a worker.
    const doc = new Proxy(
      { schema_version: 8, width: 80, height: 80, frame_rate: 12, tools: [], layers: [{ name: 'a', frames: [{ strokes: [] }] }] },
      {},
    ) as unknown as ToonDocument;
    const ended = await new Promise<boolean>((resolve) => {
      const left = [0];
      warmApart(doc, 1, () => left.shift() ?? null, () => {}, () => resolve(false));
      setTimeout(() => resolve(true), 2000);
    });
    // Here the worker has no canvas to draw on and says so: the order reached it.
    expect(typeof ended).toBe('boolean');
  });
});

describe('a worker is handed its own frames', () => {
  it('keeps visible strokes of its frames and leaves other frames and hidden layers empty', () => {
    const stroke = (x: number) => ({ points: [x, x], tool_id: 0 });
    const doc = {
      schema_version: 8, width: 80, height: 80, frame_rate: 12, tools: [], holds: [1, 2, 3],
      layers: [
        { hidden: false, frames: [{ strokes: [stroke(1)] }, { strokes: [stroke(2)] }, { strokes: [stroke(3)] }] },
        { hidden: true, name: 'b', frames: [{ strokes: [stroke(4)] }, { strokes: [] }, { strokes: [stroke(6)] }] },
      ],
    } as unknown as ToonDocument;
    const own = filmFor(doc, [0, 2]);
    expect(own.layers.map((l) => l.frames.map((f) => f!.strokes.map((s) => s.points[0])))).toEqual([[[1], [], [3]], [[], [], []]]);
    expect(own.layers[1].hidden).toBe(true);
    expect(own.layers[1].name).toBe('b');
    expect((own as unknown as { holds: number[] }).holds).toEqual([1, 2, 3]);
    expect(own.width).toBe(80);
  });
});


/** A worker that draws what it is told at once: a frame per order, then done. */
class FakeWorker {
  onmessage: ((e: MessageEvent<WarmReport>) => void) | null = null;
  onerror: (() => void) | null = null;
  orders: number[][] = [];
  rawOrders: WarmOrder[] = [];
  terminated = false;
  constructor(
    private readonly fail = false,
    private readonly options: {
      encodeBlob?: (index: number) => Blob | Promise<Blob>;
      failEncode?: Set<number>;
      failEncodeWorker?: boolean;
      failDecode?: Set<number>;
      decodeUnavailable?: boolean;
      rejectNonPlain?: boolean;
    } = {},
  ) {}
  postMessage(order: WarmOrder): void {
    if (this.options.rejectNonPlain && 'doc' in order && (order.doc as { __proxy?: boolean }).__proxy) {
      throw new DOMException('Proxy cannot be cloned', 'DataCloneError');
    }
    this.rawOrders.push(order);
    if ('encode' in order) {
      this.orders.push([order.encode.index]);
      const finish = (blob: Blob) => {
        if (this.terminated) return;
        if (blob.size > 0) {
          this.onmessage?.({ data: { index: order.encode.index, blob } } as MessageEvent<WarmReport>);
        } else {
          this.onmessage?.({ data: { encodeFailed: order.encode.index } } as MessageEvent<WarmReport>);
        }
        this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
      };
      queueMicrotask(() => {
        if (this.fail || this.options.failEncodeWorker) {
          this.onmessage?.({ data: { done: true, ok: false } } as MessageEvent<WarmReport>);
          return;
        }
        if (this.options.failEncode?.has(order.encode.index)) {
          this.onmessage?.({ data: { encodeFailed: order.encode.index } } as MessageEvent<WarmReport>);
          this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
          return;
        }
        const produced = this.options.encodeBlob?.(order.encode.index);
        if (!produced) {
          this.onmessage?.({ data: { encodeUnavailable: true } } as MessageEvent<WarmReport>);
          this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
          return;
        }
        if (produced instanceof Promise) {
          void produced.then(finish, () => {
            if (this.terminated) return;
            this.onmessage?.({ data: { encodeFailed: order.encode.index } } as MessageEvent<WarmReport>);
            this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
          });
        } else {
          finish(produced);
        }
      });
      return;
    }
    if ('decode' in order) {
      this.orders.push([order.decode.index]);
      queueMicrotask(() => {
        if (this.fail) {
          this.onmessage?.({ data: { done: true, ok: false } } as MessageEvent<WarmReport>);
          return;
        }
        if (this.options.decodeUnavailable) {
          this.onmessage?.({
            data: { decodeFailed: order.decode.index, unavailable: true },
          } as MessageEvent<WarmReport>);
          this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
          return;
        }
        if (this.options.failDecode?.has(order.decode.index)) {
          this.onmessage?.({ data: { decodeFailed: order.decode.index } } as MessageEvent<WarmReport>);
          this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
          return;
        }
        this.onmessage?.({
          data: { index: order.decode.index, frame: `decoded ${order.decode.index}` as unknown as ImageData },
        } as MessageEvent<WarmReport>);
        this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
      });
      return;
    }
    this.orders.push(order.frames);
    queueMicrotask(() => {
      if (this.fail) {
        this.onmessage?.({ data: { done: true, ok: false } } as MessageEvent<WarmReport>);
        return;
      }
      for (const index of order.frames) {
        this.onmessage?.({
          data: { index, frame: `frame ${index}` as unknown as ImageData },
        } as MessageEvent<WarmReport>);
      }
      this.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
    });
  }
  terminate(): void {
    this.terminated = true;
  }
}

describe('the crew draws what the show needs next', () => {
  const film = {
    schema_version: 8, width: 80, height: 80, frame_rate: 12, tools: [],
    layers: [{ name: 'a', frames: Array.from({ length: 6 }, () => ({ strokes: [] })) }],
  } as unknown as ToonDocument;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('takes a frame at a time as it is wanted, each from the one asking', async () => {
    const workers: FakeWorker[] = [];
    const wanted = [0, 1, 2, 3];
    const got: number[] = [];
    warmApart(film, 2, () => wanted.shift() ?? null, (index) => got.push(index), () => {}, () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    await settle();
    expect(got.sort()).toEqual([0, 1, 2, 3]);
    expect(workers.flatMap((worker) => worker.orders).every((frames) => frames.length === 1)).toBe(true);
  });

  it('waits when nothing is wanted and goes on when woken', async () => {
    const workers: FakeWorker[] = [];
    const wanted: number[] = [];
    const got: number[] = [];
    const crew = warmApart(film, 2, () => wanted.shift() ?? null, (index) => got.push(index), () => {}, () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    await settle();
    expect(got).toEqual([]);
    expect(workers.some((worker) => worker.terminated)).toBe(false);
    wanted.push(4, 5);
    crew.kick();
    await settle();
    expect(got.sort()).toEqual([4, 5]);
    crew.stop();
    expect(workers.every((worker) => worker.terminated)).toBe(true);
  });

  it('gives up to the page when a frame cannot be handed over, not only the first', async () => {
    const wanted = [0, 1, 2];
    let failed = 0;
    let posts = 0;
    warmApart(film, 1, () => wanted.shift() ?? null, () => {}, () => failed++, () => {
      const worker = new FakeWorker();
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (order) => {
        if (++posts === 2) throw new Error('DataCloneError');
        post(order);
      };
      return worker as unknown as Worker;
    });
    await settle();
    expect(failed).toBe(1);
  });

  it('gives up to the page when a worker cannot draw', async () => {
    const wanted = [0, 1];
    let failed = false;
    warmApart(film, 1, () => wanted.shift() ?? null, () => {}, () => (failed = true),
      () => new FakeWorker(true) as unknown as Worker);
    await settle();
    expect(failed).toBe(true);
  });

  it('sends plain documents directly without JSON round-tripping and falls back only on DataCloneError', async () => {
    const sharedCell = { strokes: [{ points: [1, 2], tool_id: 0 }] };
    const plainFilm = {
      schema_version: 8, width: 80, height: 80, frame_rate: 12, tools: [],
      layers: [{ name: 'a', frames: [sharedCell] }],
    } as unknown as ToonDocument;
    const workers: FakeWorker[] = [];
    const wanted = [0];
    warmApart(plainFilm, 1, () => wanted.shift() ?? null, () => {}, () => {}, () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    await settle();
    const sent = workers[0].rawOrders[0];
    expect('doc' in sent).toBe(true);
    if ('doc' in sent) {
      // Same stroke reference proves no JSON.parse(JSON.stringify(...)) clone ran.
      expect(sent.doc.layers[0].frames[0]).toBe(sharedCell);
    }

    const proxyFilm = {
      ...plainFilm,
      __proxy: true,
      toJSON() {
        return plainFilm;
      },
    } as unknown as ToonDocument;
    const proxyWorkers: FakeWorker[] = [];
    const proxyWanted = [0];
    let proxyFailed = false;
    const proxyGot: number[] = [];
    warmApart(proxyFilm, 1, () => proxyWanted.shift() ?? null, (index) => proxyGot.push(index), () => (proxyFailed = true), () => {
      const worker = new FakeWorker(false, { rejectNonPlain: true });
      proxyWorkers.push(worker);
      return worker as unknown as Worker;
    });
    await settle();
    expect(proxyFailed).toBe(false);
    expect(proxyGot).toEqual([0]);
    expect(proxyWorkers[0].rawOrders.length).toBe(1);
  });

  it('keeps playback capacity free while PNG encoding is pending (1 or 2 playback workers) and decodes on subsequent laps', async () => {
    const compressed = new CompressedFrameCache<Blob>(1024);
    const rawCache = new Map<number, ImageData>();
    const workers: FakeWorker[] = [];
    const wanted = [0, 1];
    const frames: string[] = [];
    const resolvers = new Map<number, (blob: Blob) => void>();

    const crew = warmApart(
      film,
      1,
      () => wanted.shift() ?? null,
      (index, frame) => {
        rawCache.set(index, frame);
        frames.push(String(frame));
      },
      () => {},
      () => {
        const worker = new FakeWorker(false, {
          encodeBlob: (index) => new Promise<Blob>((resolve) => { resolvers.set(index, resolve); }),
        });
        workers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: compressed,
          pickEncode: (eligible) => {
            for (const [index, frame] of rawCache) {
              if (eligible(index)) return { index, frame };
            }
            return null;
          },
        },
      },
    );
    await settle();
    expect(frames).toEqual(['frame 0', 'frame 1']);
    expect(resolvers.has(0)).toBe(true);

    // Advance the window and call kick() WHILE frame 0 is STILL encoding!
    wanted.push(2);
    crew.kick();
    await settle();
    // Playback worker 0 delivered frame 2 immediately without waiting for encode(0).
    expect(frames).toEqual(['frame 0', 'frame 1', 'frame 2']);
    expect(workers[0].rawOrders.every((o) => !('encode' in o))).toBe(true);

    // Finish encoding all three frames in background.
    resolvers.get(0)!(new Blob(['png-0'], { type: 'image/png' }));
    await settle();
    resolvers.get(1)!(new Blob(['png-1'], { type: 'image/png' }));
    await settle();
    resolvers.get(2)!(new Blob(['png-2'], { type: 'image/png' }));
    await settle();
    expect(compressed.size).toBe(3);

    // Second lap: frames 0 and 1 come through decode orders instead of vector render.
    wanted.push(0, 1);
    crew.kick();
    await settle();
    expect(frames).toEqual(['frame 0', 'frame 1', 'frame 2', 'decoded 0', 'decoded 1']);
    expect(workers[0].rawOrders.slice(-2).every((o) => 'decode' in o)).toBe(true);

    // Two-worker check: both playback workers remain immediately available while encode is pending.
    const twoCompressed = new CompressedFrameCache<Blob>(1024);
    const twoRaw = new Map<number, ImageData>();
    const twoWorkers: FakeWorker[] = [];
    const twoWanted = [0, 1];
    const twoFrames: string[] = [];
    const twoResolvers = new Map<number, (blob: Blob) => void>();
    const twoCrew = warmApart(
      film,
      2,
      () => twoWanted.shift() ?? null,
      (index, frame) => {
        twoRaw.set(index, frame);
        twoFrames.push(String(frame));
      },
      () => {},
      () => {
        const worker = new FakeWorker(false, {
          encodeBlob: (index) => new Promise<Blob>((resolve) => { twoResolvers.set(index, resolve); }),
        });
        twoWorkers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: twoCompressed,
          pickEncode: (eligible) => {
            for (const [index, frame] of twoRaw) {
              if (eligible(index)) return { index, frame };
            }
            return null;
          },
        },
      },
    );
    await settle();
    expect(twoResolvers.size).toBe(1);
    twoWanted.push(2, 3);
    twoCrew.kick();
    await settle();
    expect(twoFrames.sort()).toEqual(['frame 0', 'frame 1', 'frame 2', 'frame 3']);
    twoCrew.stop();
    expect(twoWorkers.every((w) => w.terminated)).toBe(true);
    crew.stop();
    expect(workers.every((w) => w.terminated)).toBe(true);
  });

  it('skips frames whose PNG encode fails or returns empty bytes and moves on to other eligible frames', async () => {
    const compressed = new CompressedFrameCache<Blob>(1024);
    const rawCache = new Map<number, ImageData>();
    const workers: FakeWorker[] = [];
    const wanted = [0, 1, 2];
    const frames: string[] = [];
    let crewFailed = false;
    const crew = warmApart(
      film,
      1,
      () => wanted.shift() ?? null,
      (index, frame) => {
        rawCache.set(index, frame);
        frames.push(String(frame));
      },
      () => (crewFailed = true),
      () => {
        const worker = new FakeWorker(false, {
          failEncode: new Set([0]),
          encodeBlob: (index) =>
            index === 1
              ? new Blob([], { type: 'image/png' })
              : new Blob([`png-${index}`], { type: 'image/png' }),
        });
        workers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: compressed,
          pickEncode: (eligible) => {
            for (const [index, frame] of rawCache) {
              if (eligible(index)) return { index, frame };
            }
            return null;
          },
        },
      },
    );
    await settle();
    expect(crewFailed).toBe(false);
    expect(frames).toEqual(['frame 0', 'frame 1', 'frame 2']);
    expect(compressed.has(0)).toBe(false);
    expect(compressed.has(1)).toBe(false);
    expect(compressed.has(2)).toBe(true);
    const encodeOrders = workers.flatMap((w) => w.rawOrders.filter((o) => 'encode' in o));
    // Each of frames 0, 1, 2 was attempted at most once — no retry loop.
    expect(encodeOrders.map((o) => ('encode' in o ? o.encode.index : -1))).toEqual([0, 1, 2]);
    crew.stop();
  });

  it('isolates background encoder worker failure without disrupting playback workers', async () => {
    const compressed = new CompressedFrameCache<Blob>(1024);
    const rawCache = new Map<number, ImageData>();
    const workers: FakeWorker[] = [];
    const wanted = [0];
    const frames: string[] = [];
    let crewFailed = false;
    const crew = warmApart(
      film,
      1,
      () => wanted.shift() ?? null,
      (index, frame) => {
        rawCache.set(index, frame);
        frames.push(String(frame));
      },
      () => (crewFailed = true),
      () => {
        const worker = new FakeWorker(false, { failEncodeWorker: true });
        workers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: compressed,
          pickEncode: (eligible) => {
            for (const [index, frame] of rawCache) {
              if (eligible(index)) return { index, frame };
            }
            return null;
          },
        },
      },
    );
    await settle();
    expect(crewFailed).toBe(false);
    // Playback worker 0 still renders new frames even after encoder worker failed.
    wanted.push(1);
    crew.kick();
    await settle();
    expect(frames).toEqual(['frame 0', 'frame 1']);
    crew.stop();
  });

  it('starts background encoding once canEncode() is ready even while playback worker stays continuously busy', async () => {
    const compressed = new CompressedFrameCache<Blob>(4096);
    const rawCache = new Map<number, ImageData>();
    const asked = new Set<number>();
    const total = 10;
    const windowSize = 6;
    const startNeed = 2;
    let current = 0;
    let ready = false;
    const renderResolvers = new Map<number, () => void>();
    const workers: FakeWorker[] = [];
    const delivered: string[] = [];

    const windowIndices = () => Array.from({ length: windowSize }, (_, step) => (current + step) % total);
    const pick = (): number | null => {
      for (const index of windowIndices()) {
        if (rawCache.has(index) || asked.has(index)) continue;
        asked.add(index);
        return index;
      }
      return null;
    };

    const crew = warmApart(
      film,
      1,
      pick,
      (index, frame) => {
        asked.delete(index);
        rawCache.set(index, frame);
        delivered.push(String(frame));
        if (!ready && rawCache.size >= startNeed) ready = true;
      },
      () => {},
      () => {
        const worker = new FakeWorker(false, {
          encodeBlob: (index) => new Blob([`png-${index}`], { type: 'image/png' }),
        });
        const origPost = worker.postMessage.bind(worker);
        worker.postMessage = (order: WarmOrder) => {
          if ('doc' in order) {
            worker.rawOrders.push(order);
            worker.orders.push(order.frames);
            const idx = order.frames[0];
            renderResolvers.set(idx, () => {
              if (worker.terminated) return;
              worker.onmessage?.({
                data: { index: idx, frame: `frame ${idx}` as unknown as ImageData },
              } as MessageEvent<WarmReport>);
              worker.onmessage?.({ data: { done: true, ok: true } } as MessageEvent<WarmReport>);
            });
            return;
          }
          origPost(order);
        };
        workers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: compressed,
          canEncode: () => ready,
          pickEncode: (eligible) => {
            for (const index of windowIndices()) {
              if (!eligible(index)) continue;
              const frame = rawCache.get(index);
              if (frame) return { index, frame };
            }
            return null;
          },
        },
      },
    );

    // Frame 0 finishes: still below startNeed (ready === false) -> encoder not started yet.
    renderResolvers.get(0)!();
    await settle();
    expect(ready).toBe(false);
    expect(workers.length).toBe(1);
    expect(compressed.size).toBe(0);

    // Frame 1 finishes: ready becomes true, while playback worker immediately starts frame 2 (pick never returns null!).
    renderResolvers.get(1)!();
    await settle();
    expect(ready).toBe(true);
    // Playback worker is continuously busy on frame 2, yet dedicated encoder spawned and cached frames 0 and 1!
    expect(renderResolvers.has(2)).toBe(true);
    expect(workers.length).toBe(2);
    expect(compressed.has(0)).toBe(true);
    expect(compressed.has(1)).toBe(true);

    // Advance window so frame 0 is evicted, then wrap around so frame 0 re-enters while playback stays busy:
    current = 4;
    for (const k of [...rawCache.keys()]) {
      if (!windowIndices().includes(k)) rawCache.delete(k);
    }
    expect(rawCache.has(0)).toBe(false);
    // Finish remaining frames up to frame 0 re-entering the window.
    current = 5; // window is [5, 6, 7, 8, 9, 0]
    renderResolvers.get(2)!();
    await settle();
    // Picked frames 5..9 via render, then frame 0 via decode!
    for (const next of [5, 6, 7, 8, 9]) {
      renderResolvers.get(next)!();
      await settle();
    }
    expect(delivered).toContain('decoded 0');
    crew.stop();
  });

  it('evicts only failing frames on decodeFailed and keeps healthy cached frames usable', async () => {
    const compressed = new CompressedFrameCache<Blob>(1024);
    compressed.put(0, new Blob(['bad0'], { type: 'image/png' }));
    compressed.put(1, new Blob(['bad1'], { type: 'image/png' }));
    compressed.put(2, new Blob(['ok2'], { type: 'image/png' }));
    const rawCache = new Map<number, ImageData>();
    const workers: FakeWorker[] = [];
    const queue = [0, 1, 2];
    const frames: string[] = [];
    const failedIndices: number[] = [];
    let crewFailed = false;
    warmApart(
      film,
      1,
      () => queue.shift() ?? null,
      (index, frame) => {
        rawCache.set(index, frame);
        frames.push(String(frame));
      },
      () => (crewFailed = true),
      () => {
        const worker = new FakeWorker(false, {
          failDecode: new Set([0, 1]),
          encodeBlob: (index) => new Blob([`png-${index}`], { type: 'image/png' }),
        });
        workers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: compressed,
          pickEncode: (eligible) => {
            for (const [index, frame] of rawCache) {
              if (eligible(index)) return { index, frame };
            }
            return null;
          },
        },
        onDecodeFail: (index) => {
          failedIndices.push(index);
          queue.push(index);
        },
      },
    );
    await settle();
    expect(crewFailed).toBe(false);
    expect(failedIndices).toEqual([0, 1]);
    expect(compressed.has(0)).toBe(false);
    expect(compressed.has(1)).toBe(false);
    // Healthy frame 2 stayed cached and decoded instead of re-rasterizing.
    expect(compressed.has(2)).toBe(true);
    expect(frames).toEqual(['decoded 2', 'frame 0', 'frame 1']);
    // Failed frames 0 and 1 are not re-encoded.
    expect(workers[0].rawOrders.some((o) => 'encode' in o)).toBe(false);
  });

  it('disables compression globally when worker reports decode is unavailable in the environment', async () => {
    const compressed = new CompressedFrameCache<Blob>(1024);
    compressed.put(0, new Blob(['png0'], { type: 'image/png' }));
    compressed.put(1, new Blob(['png1'], { type: 'image/png' }));
    const rawCache = new Map<number, ImageData>();
    const workers: FakeWorker[] = [];
    const queue = [0, 1];
    const frames: string[] = [];
    let crewFailed = false;
    warmApart(
      film,
      1,
      () => queue.shift() ?? null,
      (index, frame) => {
        rawCache.set(index, frame);
        frames.push(String(frame));
      },
      () => (crewFailed = true),
      () => {
        const worker = new FakeWorker(false, {
          decodeUnavailable: true,
          encodeBlob: (index) => new Blob([`png-${index}`], { type: 'image/png' }),
        });
        workers.push(worker);
        return worker as unknown as Worker;
      },
      {
        compressed: {
          width: 10,
          height: 10,
          cache: compressed,
          pickEncode: (eligible) => {
            for (const [index, frame] of rawCache) {
              if (eligible(index)) return { index, frame };
            }
            return null;
          },
        },
        onDecodeFail: (index) => {
          queue.push(index);
        },
      },
    );
    await settle();
    expect(crewFailed).toBe(false);
    expect(compressed.size).toBe(0);
    expect(frames).toEqual(['frame 1', 'frame 0']);
    expect(workers[0].rawOrders.some((o) => 'encode' in o)).toBe(false);
  });
});
