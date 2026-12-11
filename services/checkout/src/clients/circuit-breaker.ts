export class CircuitOpenError extends Error {
  constructor(service: string) {
    super(`circuit open for ${service}`);
    this.name = "CircuitOpenError";
  }
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | undefined;
  private probing = false;
  private generation = 0;

  constructor(
    private readonly service: string,
    private readonly now: () => number = () => performance.now(),
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 5000,
  ) {}

  async execute<T>(operation: () => Promise<T>, isFailure: (error: unknown) => boolean): Promise<T> {
    const probe = this.openedAt !== undefined;
    if (this.openedAt !== undefined) {
      if (this.probing || this.now() - this.openedAt < this.cooldownMs) {
        throw new CircuitOpenError(this.service);
      }
      this.probing = true;
    }
    const generation = this.generation;
    try {
      const result = await operation();
      this.record(generation, probe, false);
      return result;
    } catch (error) {
      this.record(generation, probe, isFailure(error));
      throw error;
    } finally {
      if (probe) this.probing = false;
    }
  }

  private record(generation: number, probe: boolean, failed: boolean): void {
    if (generation !== this.generation) return;

    if (!failed) {
      this.failures = 0;
      this.openedAt = undefined;
    } else if (probe || ++this.failures >= this.failureThreshold) {
      this.openedAt = this.now();
      this.generation++;
    }
  }
}
