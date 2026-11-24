export interface BenchmarkCase {
  readonly name: string;
  readonly setup: () => BenchmarkInstance;
}

export interface BenchmarkInstance {
  run(iterations: number): void;
  destroy(): void;
}

export interface BenchmarkResult {
  readonly name: string;
  readonly iterations: number;
  readonly samples: readonly number[];
  readonly medianMs: number;
  readonly opsPerSecond: number;
}

export interface BenchmarkOptions {
  readonly iterations: number;
  readonly samples?: number;
  readonly warmup?: number;
}

export function runBenchmark(
  benchmark: BenchmarkCase,
  options: BenchmarkOptions,
): BenchmarkResult {
  const samples = options.samples ?? 9;
  const warmup = options.warmup ?? 3;

  if (!Number.isInteger(samples) || samples < 1) {
    throw new RangeError('samples must be a positive integer.');
  }
  if (!Number.isInteger(warmup) || warmup < 0) {
    throw new RangeError('warmup must be a non-negative integer.');
  }
  if (!Number.isInteger(options.iterations) || options.iterations < 0) {
    throw new RangeError('iterations must be a non-negative integer.');
  }

  for (let index = 0; index < warmup; index += 1) {
    const instance = benchmark.setup();

    try {
      instance.run(options.iterations);
    } finally {
      instance.destroy();
    }
  }

  const timings: number[] = [];

  for (let sample = 0; sample < samples; sample += 1) {
    const instance = benchmark.setup();

    const start = performance.now();

    try {
      instance.run(options.iterations);
      timings.push(performance.now() - start);
    } finally {
      instance.destroy();
    }
  }

  const ordered = [...timings].sort(
    (left, right) => left - right,
  );
  const medianMs = ordered[
    Math.floor(ordered.length / 2)
  ];

  let opsPerSecond = 0;
  if (options.iterations > 0) {
    opsPerSecond = medianMs === 0 ? Number.POSITIVE_INFINITY : (options.iterations / medianMs) * 1000;
  }

  return {
    name: benchmark.name,
    iterations: options.iterations,
    samples: timings,
    medianMs,
    opsPerSecond,
  };
}
