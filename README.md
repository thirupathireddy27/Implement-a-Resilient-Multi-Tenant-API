# Resilient Multi-Tenant API with Bulkhead Pattern

This repository contains a fully containerized, resilient multi-tenant REST API implemented in Go. It demonstrates the **Bulkhead Pattern** by isolating resources (thread pools and database connection pools) between three different customer tiers: **free**, **pro**, and **enterprise**. It also incorporates **sliding-window rate limiting** and **independent circuit breakers** for each tier to prevent cascading failures and guarantee SLAs.

---

## Architecture Diagram

```mermaid
graph TD
    Client[Client Requests] --> Router[API Router / Middleware]
    
    subgraph Bulkhead Isolation Tiers
        Router --> |X-Tenant-Tier: free| FreeBulkhead[Free Tier Bulkhead]
        Router --> |X-Tenant-Tier: pro| ProBulkhead[Pro Tier Bulkhead]
        Router --> |X-Tenant-Tier: enterprise| EntBulkhead[Enterprise Tier Bulkhead]
    end

    subgraph Free Tier Components
        FreeBulkhead --> FreeRL[Rate Limiter: 100/min]
        FreeRL --> FreeCB[Circuit Breaker]
        FreeCB --> FreeTP[Thread Pool Bulkhead: Size 10]
        FreeTP --> FreeCP[DB Conn Pool: Max 5]
    end

    subgraph Pro Tier Components
        ProBulkhead --> ProRL[Rate Limiter: 1000/min]
        ProRL --> ProCB[Circuit Breaker]
        ProCB --> ProTP[Thread Pool Bulkhead: Size 30]
        ProTP --> ProCP[DB Conn Pool: Max 20]
    end

    subgraph Enterprise Tier Components
        EntBulkhead --> EntRL[Rate Limiter: Unlimited]
        EntRL --> EntCB[Circuit Breaker]
        EntCB --> EntTP[Thread Pool Bulkhead: Size 60]
        EntTP --> EntCP[DB Conn Pool: Max 50]
    end

    FreeCP --> Postgres[(PostgreSQL Database)]
    ProCP --> Postgres
    EntCP --> Postgres
```

---

## Configuration & Resource Isolation Matrix

| Tenant Tier | Rate Limit | Max DB Connections | Thread Pool Size | Circuit Breaker Cooldown |
| :--- | :--- | :--- | :--- | :--- |
| **free** | 100 / minute | 5 | 10 | 10 seconds |
| **pro** | 1000 / minute | 20 | 30 | 10 seconds |
| **enterprise** | Unlimited | 50 | 60 | 10 seconds |

---

## Setup & Running the Application

### Prerequisites
- [Docker](https://www.docker.com/) and [Docker Compose](https://docs.docker.com/compose/) installed.

### Setup Steps
1. **Prepare Environment Config**:
   Copy the example environment configuration to `.env`:
   ```bash
   cp .env.example .env
   ```

2. **Build and Start Containers**:
   Spin up the PostgreSQL database (`db`) and the API service (`api`):
   ```bash
   docker-compose up --build
   ```
   *The database is automatically seeded using the `init-db.sql` script mounted to the Postgres entrypoint container.*

3. **Verify Containers Health**:
   Wait a moment for both containers to become healthy. You can verify using:
   ```bash
   docker compose ps
   ```

---

## Verification & API Endpoints

### 1. Health Check
Checks if the API service is up and running.
- **Route**: `GET /health`
- **Request**:
  ```bash
  curl -i http://localhost:8080/health
  ```
- **Response (200 OK)**:
  ```json
  {"status": "healthy"}
  ```

### 2. Data Retrieval
Fetches the seeded data from the database corresponding to the request's tier.
- **Route**: `GET /api/data`
- **Required Header**: `X-Tenant-Tier: <free|pro|enterprise>`
- **Requests**:
  ```bash
  # Free tier
  curl -i -H "X-Tenant-Tier: free" http://localhost:8080/api/data

  # Pro tier
  curl -i -H "X-Tenant-Tier: pro" http://localhost:8080/api/data

  # Enterprise tier
  curl -i -H "X-Tenant-Tier: enterprise" http://localhost:8080/api/data
  ```
- **Error Response (400 Bad Request)** when header is missing or invalid:
  ```bash
  curl -i http://localhost:8080/api/data
  ```

### 3. Rate Limiting Verification
- **Free Tier Limit**: 100 requests/minute.
- **Pro Tier Limit**: 1000 requests/minute.
- Send consecutive requests (e.g. 101 requests for free tier) to trigger the limit. Subsequent requests within the same minute will receive:
  - **Status**: `429 Too Many Requests`
  - **Body**: `{"error": "Too Many Requests"}`

### 4. Bulkhead Metrics
Exposes the real-time utilization of the thread pools, connection pools, and circuit breakers for each tier.
- **Route**: `GET /metrics/bulkheads`
- **Request**:
  ```bash
  curl -i http://localhost:8080/metrics/bulkheads
  ```
- **Response (200 OK)**:
  ```json
  {
    "enterprise": {
      "connectionPool": {
        "active": 0,
        "idle": 0,
        "pending": 0,
        "max": 50
      },
      "threadPool": {
        "active": 0,
        "queued": 0,
        "poolSize": 60
      },
      "circuitBreaker": {
        "state": "CLOSED",
        "failures": 0
      }
    },
    "free": {
      "connectionPool": {
        "active": 0,
        "idle": 0,
        "pending": 0,
        "max": 5
      },
      "threadPool": {
        "active": 0,
        "queued": 0,
        "poolSize": 10
      },
      "circuitBreaker": {
        "state": "CLOSED",
        "failures": 0
      }
    },
    "pro": {
      "connectionPool": {
        "active": 0,
        "idle": 0,
        "pending": 0,
        "max": 20
      },
      "threadPool": {
        "active": 0,
        "queued": 0,
        "poolSize": 30
      },
      "circuitBreaker": {
        "state": "CLOSED",
        "failures": 0
      }
    }
  }
  ```

### 5. Circuit Breaker Simulation
Each tier operates under an independent circuit breaker that trips after 5 consecutive failures.
1. **Force failures** on the `free` tier using the testability parameter `?force_error=true`:
   ```bash
   for i in {1..5}; do curl -H "X-Tenant-Tier: free" "http://localhost:8080/api/data?force_error=true"; done
   ```
2. **Query metrics** and check the states:
   ```bash
   curl http://localhost:8080/metrics/bulkheads
   ```
   You will notice the `"free"` circuit breaker state is now `OPEN` and failures is `5`.
3. **Verify isolation**:
   - Requests to the `free` tier fail immediately without making database calls.
   - Requests to the `pro` and `enterprise` tiers still succeed normally (since they are isolated).
4. **Cooldown transition**: Wait 10 seconds. The next request to the `free` tier will test the system (state: `HALF_OPEN`). A successful request will reset the breaker back to `CLOSED`.

---

## Load Testing
A script is provided to test resource isolation under load.
- **Location**: `load-test.sh`
- **Usage**:
  ```bash
  chmod +x load-test.sh
  ./load-test.sh
  ```
The script concurrently floods the `free` tier (driving it to saturation and rate limits) while maintaining a low, steady rate of requests for `pro` and `enterprise` tiers. 

The output will prove that **pro** and **enterprise** requests continue to succeed with low latency while the **free** requests are throttled (429) or shed (503).
