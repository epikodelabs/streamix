import { runBenchmark } from '../../../benchmarks/benchmark-harness';

describe('Angular benchmark harness', () => {
  it('rejects invalid counts before setting up a benchmark', () => {
    const setup = jasmine.createSpy('setup');
    const benchmark = { name: 'fixture', setup };

    for (const samples of [0, -1, 1.5, Infinity, NaN]) {
      expect(() => runBenchmark(benchmark, { iterations: 1, samples })).toThrowError(RangeError, /samples/);
    }
    expect(() => runBenchmark(benchmark, { iterations: 1, warmup: -1 })).toThrowError(RangeError, /warmup/);
    expect(() => runBenchmark(benchmark, { iterations: -1 })).toThrowError(RangeError, /iterations/);
    expect(setup).not.toHaveBeenCalled();
  });

  it('reports zero throughput for an empty workload', () => {
    const run = jasmine.createSpy('run');
    const destroy = jasmine.createSpy('destroy');
    const result = runBenchmark({ name: 'fixture', setup: () => ({ run, destroy }) },
      { iterations: 0, samples: 1, warmup: 0 });

    expect(result.samples.length).toBe(1);
    expect(Number.isFinite(result.medianMs)).toBeTrue();
    expect(result.opsPerSecond).toBe(0);
    expect(run).toHaveBeenCalledOnceWith(0);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('reports infinite throughput for a nonempty sample below timer resolution', () => {
    spyOn(performance, 'now').and.returnValue(0);
    const benchmark = { name: 'fixture', setup: () => ({ run() {}, destroy() {} }) };

    expect(runBenchmark(benchmark, { iterations: 100, samples: 1, warmup: 0 }))
      .toEqual(jasmine.objectContaining({ medianMs: 0, opsPerSecond: Number.POSITIVE_INFINITY }));
    expect(runBenchmark(benchmark, { iterations: 0, samples: 1, warmup: 0 }).opsPerSecond).toBe(0);
  });

  it('destroys an instance when a measured run throws', () => {
    const destroy = jasmine.createSpy('destroy');
    const run = () => { throw new Error('failed sample'); };

    expect(() => runBenchmark({ name: 'fixture', setup: () => ({ run, destroy }) },
      { iterations: 1, warmup: 0 })).toThrowError('failed sample');
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
