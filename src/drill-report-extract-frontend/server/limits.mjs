import { AppError } from './errors.mjs';

export class AdmissionGate {
  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
    this.busy = false;
    this.paused = false;
    this.reservations = [];
    this.attempts = [];
    this.totalRequests = 0;
    this.totalPages = 0;
  }

  acquire() {
    const now = this.now();
    this.attempts = this.attempts.filter(time => now - time < 60_000);
    if (this.attempts.length >= 10) {
      throw new AppError(429, 'rate_limited', 'Too many upload attempts. Wait one minute.');
    }
    this.attempts.push(now);
    if (!this.config.enabled || this.paused) {
      throw new AppError(503, 'analysis_paused', 'A previous analysis is unresolved or uploads are disabled. Wait for status recovery; contact the operator if this persists.');
    }
    if (this.busy) {
      throw new AppError(429, 'busy', 'Another report is being processed. Try again later.');
    }
    this.busy = true;
  }

  reserve(pages) {
    const now = this.now();
    this.reservations = this.reservations.filter(item => now - item.time < 86_400_000);
    const hourly = this.reservations.filter(item => now - item.time < 3_600_000);
    const sum = items => items.reduce((total, item) => total + item.pages, 0);
    const c = this.config;
    if (hourly.length >= c.hourlyRequests || this.reservations.length >= c.dailyRequests
        || this.totalRequests >= c.lifetimeRequests || sum(hourly) + pages > c.hourlyPages
        || sum(this.reservations) + pages > c.dailyPages || this.totalPages + pages > c.lifetimePages) {
      throw new AppError(429, 'usage_limit', 'The shared demo usage allowance is exhausted. Try later or contact the operator.');
    }
    this.reservations.push({ time: now, pages });
    this.totalRequests += 1;
    this.totalPages += pages;
  }

  release({ uncertain = false } = {}) {
    this.busy = false;
    if (uncertain) this.paused = true;
  }

  resolveUncertainty() {
    this.paused = false;
  }
}
