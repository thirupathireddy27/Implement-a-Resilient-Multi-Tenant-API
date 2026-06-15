const express = require('express');
const { Pool } = require('pg');

const app = express();
app.use(express.json());

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://tenant_user:tenant_password@localhost:5432/tenant_db?sslmode=disable';
const API_PORT = process.env.API_PORT || 8080;

// Resilience Components Definitions

class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.timestamps = [];
  }

  allow() {
    if (this.limit <= 0) return true; // Unlimited
    const now = Date.now();
    const cutoff = now - this.windowMs;

    // Remove expired timestamps
    this.timestamps = this.timestamps.filter(ts => ts > cutoff);

    if (this.timestamps.length < this.limit) {
      this.timestamps.push(now);
      return true;
    }
    return false;
  }
}

class AsyncThreadPool {
  constructor(poolSize) {
    this.poolSize = poolSize;
    this.active = 0;
    this.queue = [];
  }

  async run(taskFn) {
    // Keep max queue length to 100 to prevent infinite memory usage under load
    const maxQueue = 100;
    if (this.queue.length >= maxQueue) {
      throw new Error("thread pool queue is full");
    }

    return new Promise((resolve, reject) => {
      this.queue.push({ taskFn, resolve, reject });
      this.processQueue();
    });
  }

  processQueue() {
    while (this.active < this.poolSize && this.queue.length > 0) {
      const { taskFn, resolve, reject } = this.queue.shift();
      this.active++;
      taskFn()
        .then(resolve)
        .catch(reject)
        .finally(() => {
          this.active--;
          this.processQueue();
        });
    }
  }

  getStats() {
    return {
      active: this.active,
      queued: this.queue.length,
      poolSize: this.poolSize
    };
  }
}

class CircuitBreaker {
  constructor(maxFailures, cooldownMs) {
    this.maxFailures = maxFailures;
    this.cooldownMs = cooldownMs;
    this.state = "CLOSED"; // CLOSED, OPEN, HALF_OPEN
    this.failures = 0;
    this.lastStateChange = Date.now();
  }

  allow() {
    const now = Date.now();
    if (this.state === "OPEN") {
      if (now - this.lastStateChange > this.cooldownMs) {
        this.state = "HALF_OPEN";
        this.failures = 0;
        this.lastStateChange = now;
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess() {
    this.failures = 0;
    if (this.state === "HALF_OPEN") {
      this.state = "CLOSED";
      this.lastStateChange = Date.now();
    }
  }

  recordFailure() {
    this.failures++;
    if (this.state === "HALF_OPEN" || this.failures >= this.maxFailures) {
      this.state = "OPEN";
      this.lastStateChange = Date.now();
    }
  }

  getStats() {
    return {
      state: this.state,
      failures: this.failures
    };
  }
}

// Bulkhead Configuration & Initialization

const bulkheads = {
  free: {
    pool: new Pool({ connectionString: DATABASE_URL, max: 5 }),
    threadPool: new AsyncThreadPool(10),
    rateLimiter: new RateLimiter(100, 60000), // 100 per minute
    circuitBreaker: new CircuitBreaker(5, 10000), // 5 failures, 10s cooldown
    maxConnections: 5
  },
  pro: {
    pool: new Pool({ connectionString: DATABASE_URL, max: 20 }),
    threadPool: new AsyncThreadPool(30),
    rateLimiter: new RateLimiter(1000, 60000), // 1000 per minute
    circuitBreaker: new CircuitBreaker(5, 10000),
    maxConnections: 20
  },
  enterprise: {
    pool: new Pool({ connectionString: DATABASE_URL, max: 50 }),
    threadPool: new AsyncThreadPool(60),
    rateLimiter: new RateLimiter(0, 60000), // Unlimited
    circuitBreaker: new CircuitBreaker(5, 10000),
    maxConnections: 50
  }
};

// Endpoints

// 1. Health Check
app.get('/health', (req, res) => {
  res.status(200).json({ status: "healthy" });
});

// 2. Metrics Endpoint
app.get('/metrics/bulkheads', (req, res) => {
  const stats = {};
  for (const [tier, bulkhead] of Object.entries(bulkheads)) {
    const threadStats = bulkhead.threadPool.getStats();
    const cbStats = bulkhead.circuitBreaker.getStats();
    
    // Connection Pool stats calculation from node-postgres pool
    const activeConns = bulkhead.pool.totalCount - bulkhead.pool.idleCount;
    const idleConns = bulkhead.pool.idleCount;
    const pendingConns = bulkhead.pool.waitingCount;

    stats[tier] = {
      connectionPool: {
        active: activeConns,
        idle: idleConns,
        pending: pendingConns,
        max: bulkhead.maxConnections
      },
      threadPool: {
        active: threadStats.active,
        queued: threadStats.queued,
        poolSize: threadStats.poolSize
      },
      circuitBreaker: {
        state: cbStats.state,
        failures: cbStats.failures
      }
    };
  }
  res.status(200).json(stats);
});

// 3. Data Retrieval
app.get('/api/data', async (req, res) => {
  const tier = req.headers['x-tenant-tier'];

  if (!tier || !bulkheads[tier]) {
    return res.status(400).json({ error: "X-Tenant-Tier header is missing or invalid" });
  }

  const bulkhead = bulkheads[tier];

  // A. Rate Limiting Check
  if (!bulkhead.rateLimiter.allow()) {
    return res.status(429).json({ error: "Too Many Requests" });
  }

  // B. Circuit Breaker Check
  if (!bulkhead.circuitBreaker.allow()) {
    return res.status(503).json({ error: "Circuit Breaker is OPEN" });
  }

  // C. Thread Pool Execution
  try {
    const data = await bulkhead.threadPool.run(async () => {
      // Testability: Simulate forced error
      if (req.query.force_error === 'true') {
        bulkhead.circuitBreaker.recordFailure();
        throw new Error("simulated failure");
      }

      // D. DB Connection Pool Execution
      let client;
      try {
        client = await bulkhead.pool.connect();
        const queryResult = await client.query(
          'SELECT id, tier, payload, created_at FROM tenant_data WHERE tier = $1',
          [tier]
        );
        bulkhead.circuitBreaker.recordSuccess();
        return queryResult.rows;
      } catch (dbErr) {
        bulkhead.circuitBreaker.recordFailure();
        throw dbErr;
      } finally {
        if (client) client.release();
      }
    });

    res.status(200).json(data);
  } catch (err) {
    if (err.message === "thread pool queue is full") {
      return res.status(503).json({ error: "Service Temporarily Unavailable (Bulkhead Saturated)" });
    }
    res.status(500).json({ error: err.message });
  }
});

// Start Server & Connect to DB
async function start() {
  console.log("Connecting to PostgreSQL database and initializing connection pools...");
  // Retry database connections a few times on startup
  for (let i = 0; i < 5; i++) {
    try {
      await testPoolConnection(bulkheads.free.pool, 'free');
      await testPoolConnection(bulkheads.pro.pool, 'pro');
      await testPoolConnection(bulkheads.enterprise.pool, 'enterprise');
      break;
    } catch (err) {
      console.log(`Database not fully ready yet. Retrying in 2 seconds... (Attempt ${i + 1}/5)`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  app.listen(API_PORT, () => {
    console.log(`Resilient Multi-Tenant API listening on port ${API_PORT}`);
  });
}

async function testPoolConnection(pool, tierName) {
  let client;
  try {
    client = await pool.connect();
  } finally {
    if (client) client.release();
  }
}

start();
