/**
 * Internal per-consumer delivery budget.
 *
 * A budget separates the two concerns the runtime research asks us to keep
 * apart:
 *
 * - **producer admission** — how fast a source may push work into the
 *   pipeline (owned by `pushChannel` and the shared connect helper in
 *   `push-channel-source`);
 * - **subscriber delivery** — how much one consumer may lag behind without
 *   discarding, rejecting, or coalescing values.
 *
 * Each subscription owns one budget, so a slow consumer is bounded by its own
 * policy and never grows an unbounded backlog nor slows another consumer.
 * Defaults reproduce the historical behavior: discrete, unbounded, FIFO.
 *
 * This module is internal. It is intentionally not re-exported from the
 * package entry points; the operator and adapter surfaces adopt it before any
 * public queue-class API is committed.
 */

/** Delivery class of one consumer. */
export type DeliveryClass = "discrete" | "ordered" | "analog" | "pull";

/** Overflow behavior when a bounded budget is full. */
export type DeliveryOverflowPolicy =
  | "grow"
  | "drop-oldest"
  | "drop-newest"
  | "replace-latest"
  | "error";

export interface DeliveryBudgetOptions {
  /**
   * Delivery class. Defaults to `discrete`.
   *
   * - `discrete` preserves every value; a finite capacity only permits the
   *   `error` policy.
   * - `ordered` keeps a bounded FIFO and applies its overflow policy.
   * - `analog` keeps at most one pending value, replacing it on overflow.
   * - `pull` keeps no backlog: a value is only delivered when the consumer
   *   is ready, otherwise it is dropped.
   */
  delivery?: DeliveryClass;
  /**
   * Maximum queued deliveries. Defaults to unbounded for `discrete`, 16 for
   * `ordered`, 1 for `analog`, and 0 for `pull`.
   */
  capacity?: number;
  /** Overflow behavior; defaults depend on the delivery class. */
  overflow?: DeliveryOverflowPolicy;
}

/** Frozen per-consumer snapshot for diagnostics. */
export interface DeliveryBudgetStats {
  readonly delivery: DeliveryClass;
  readonly capacity: number;
  readonly overflow: DeliveryOverflowPolicy;
  /** Deliveries waiting for the consumer. */
  readonly pending: number;
  /** Deliveries handed to the consumer. */
  readonly delivered: number;
  /** Deliveries discarded by a drop/replace policy or by `pull`. */
  readonly dropped: number;
  /** Overflow attempts rejected by the `error` policy. */
  readonly rejected: number;
}

const DEFAULT_CAPACITY: Record<DeliveryClass, number> = {
  discrete: Infinity,
  ordered: 16,
  analog: 1,
  pull: 0,
};

const DEFAULT_OVERFLOW: Record<DeliveryClass, DeliveryOverflowPolicy> = {
  discrete: "grow",
  ordered: "drop-oldest",
  analog: "replace-latest",
  pull: "drop-newest",
};

function isDeliveryClass(value: unknown): value is DeliveryClass {
  return value === "discrete" || value === "ordered" || value === "analog" || value === "pull";
}

function assertCapacity(value: number): number {
  if (value !== Infinity && (!Number.isSafeInteger(value) || value < 1)) {
    throw new RangeError("Delivery budget capacity must be a positive safe integer");
  }
  return value;
}

/**
 * A single consumer's delivery queue and overflow policy.
 *
 * `enqueue` never mutates the consumer; callers decide when to drain.
 * `dequeue` counts a delivery only when an item is actually returned.
 */
export class DeliveryBudget<T> {
  readonly delivery: DeliveryClass;
  readonly capacity: number;
  readonly overflow: DeliveryOverflowPolicy;

  private readonly items: T[] = [];
  private deliveredCount = 0;
  private droppedCount = 0;
  private rejectedCount = 0;

  constructor(options: DeliveryBudgetOptions = {}) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("Delivery budget options must be an object");
    }
    const delivery = options.delivery ?? "discrete";
    if (!isDeliveryClass(delivery)) {
      throw new TypeError(`Unknown delivery class: ${String(delivery)}`);
    }

    this.delivery = delivery;

    if (delivery === "analog") {
      // Conflation is defined as keep-latest; capacity and overflow are fixed.
      this.capacity = 1;
      this.overflow = "replace-latest";
      return;
    }
    if (delivery === "pull") {
      // Pull consumers hold no backlog; the producer only delivers on demand.
      this.capacity = 0;
      this.overflow = "drop-newest";
      return;
    }

    const capacity = assertCapacity(options.capacity ?? DEFAULT_CAPACITY[delivery]);
    const overflow = options.overflow
      ?? (delivery === "discrete" && capacity !== Infinity ? "error" : DEFAULT_OVERFLOW[delivery]);

    if (delivery === "discrete") {
      // Discrete delivery promises lossless or explicit rejection.
      if (overflow !== "grow" && overflow !== "error") {
        throw new TypeError(
          `Discrete delivery cannot drop values; use the ordered class for a "${overflow}" policy`,
        );
      }
    } else {
      if (overflow !== "drop-oldest" && overflow !== "drop-newest" && overflow !== "error") {
        throw new TypeError(
          `Ordered delivery requires drop-oldest, drop-newest, or error; received "${overflow}"`,
        );
      }
    }

    this.capacity = capacity;
    this.overflow = overflow;
  }

  /**
   * Offers one delivery to the consumer's queue.
   *
   * Returns `true` when the value was queued or coalesced, and `false` when a
   * drop policy discarded it. The `error` policy throws after recording the
   * rejection so the caller can route the failure to the owner.
   */
  enqueue(item: T): boolean {
    switch (this.delivery) {
      case "pull":
        this.droppedCount++;
        return false;

      case "analog":
        if (this.items.length === 1) {
          this.items[0] = item;
          this.droppedCount++;
        } else {
          this.items.push(item);
        }
        return true;

      case "discrete":
        if (this.items.length >= this.capacity) {
          // Only the error policy can reach this branch: discrete is unbounded
          // or explicitly rejecting.
          this.rejectedCount++;
          throw new Error("Delivery budget capacity exceeded");
        }
        this.items.push(item);
        return true;

      case "ordered":
        if (this.items.length >= this.capacity) {
          if (this.overflow === "drop-oldest") {
            this.items.shift();
            this.droppedCount++;
          } else if (this.overflow === "drop-newest") {
            this.droppedCount++;
            return false;
          } else {
            this.rejectedCount++;
            throw new Error("Delivery budget capacity exceeded");
          }
        }
        this.items.push(item);
        return true;
    }
  }

  /** Removes and returns the next queued delivery, if any. */
  dequeue(): T | undefined {
    if (this.items.length === 0) return undefined;
    this.deliveredCount++;
    return this.items.shift();
  }

  /** Drops every queued delivery without affecting the counters. */
  clear(): void {
    this.items.length = 0;
  }

  /** Number of deliveries waiting for the consumer. */
  get pending(): number {
    return this.items.length;
  }

  /** Frozen diagnostics snapshot. */
  get stats(): DeliveryBudgetStats {
    return Object.freeze({
      delivery: this.delivery,
      capacity: this.capacity,
      overflow: this.overflow,
      pending: this.items.length,
      delivered: this.deliveredCount,
      dropped: this.droppedCount,
      rejected: this.rejectedCount,
    });
  }
}
