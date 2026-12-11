import { AppError } from './errors.mjs';

export class AdmissionGate {
  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
    this.busy = false;
    this.paused = false;
    this.unresolved = 0;
    this.active = 0;
    this.attemptLimit = config.attemptLimit ?? 10;
    this.analysisConcurrency = config.analysisConcurrency ?? 1;
    this.reservations = [];
    this.attempts = [];
    this.totalRequests = 0;
    this.totalPages = 0;
  }

  acquire() {
    const now = this.now();
    this.attempts = this.attempts.filter(time => now - time < 60_000);
    if (this.attempts.length >= this.attemptLimit) {
      throw new AppError(429, 'rate_limited', 'Too many upload attempts. Wait one minute.');
    }
    this.attempts.push(now);
    if (!this.config.enabled || this.paused) {
      throw new AppError(503, 'analysis_paused', 'A previous analysis is unresolved or uploads are disabled. Wait for status recovery; contact the operator if this persists.');
    }
    if (this.active >= this.analysisConcurrency) {
      throw new AppError(429, 'busy', 'The report analysis capacity is full. Try again later.');
    }
    this.active += 1;
    this.busy = true;
  }

  reserve(pages) {
    const now = this.now();
    this.reservations = this.reservations.filter(item => now - item.time < 86_400_000);
    const hourly = this.reservations.filter(item => now - item.time < 3_600_000);
    const hourlyRequests = hourly.filter(item => !item.stageOnly).length;
    const dailyRequests = this.reservations.filter(item => !item.stageOnly).length;
    const sum = items => items.reduce((total, item) => total + item.pages, 0);
    const c = this.config;
    if (hourlyRequests >= c.hourlyRequests || dailyRequests >= c.dailyRequests
        || this.totalRequests >= c.lifetimeRequests || sum(hourly) + pages > c.hourlyPages
        || sum(this.reservations) + pages > c.dailyPages || this.totalPages + pages > c.lifetimePages) {
      throw new AppError(429, 'usage_limit', 'The shared demo usage allowance is exhausted. Try later or contact the operator.');
    }
    this.reservations.push({ time: now, pages });
    this.totalRequests += 1;
    this.totalPages += pages;
  }

  reserveAdditionalPages(pages) {
    const now = this.now();
    this.reservations = this.reservations.filter(item => now - item.time < 86_400_000);
    const hourly = this.reservations.filter(item => now - item.time < 3_600_000);
    const sum = items => items.reduce((total, item) => total + item.pages, 0);
    const c = this.config;
    if (sum(hourly) + pages > c.hourlyPages || sum(this.reservations) + pages > c.dailyPages
        || this.totalPages + pages > c.lifetimePages) {
      throw new AppError(429, 'usage_limit', 'The shared demo usage allowance is exhausted. Try later or contact the operator.');
    }
    this.reservations.push({ time: now, pages, stageOnly: true });
    this.totalPages += pages;
  }

  release({ uncertain = false } = {}) {
    this.active = Math.max(0, this.active - 1);
    this.busy = this.active > 0;
    if (uncertain) {
      this.unresolved += 1;
      this.paused = true;
    }
  }

  resolveUncertainty() {
    this.unresolved = Math.max(0, this.unresolved - 1);
    this.paused = this.unresolved > 0;
  }
}

export class BoundaryGate {
  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
    this.active = 0;
    this.attempts = [];
  }

  acquire() {
    const now = this.now();
    this.attempts = this.attempts.filter(time => now - time < 60_000);
    if (this.attempts.length >= (this.config.boundaryAttemptsPerMinute ?? 10)) {
      throw new AppError(429, 'rate_limited', 'Boundary detection is temporarily busy. Try again later.');
    }
    if (this.active >= (this.config.boundaryConcurrency ?? 1)) {
      throw new AppError(429, 'busy', 'Boundary detection is already in progress. Try again later.');
    }
    this.attempts.push(now);
    this.active += 1;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
  }
}
