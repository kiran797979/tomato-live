# Tomato Live — Performance Report (Phase 9)

## Test Environment
- **Host**: Windows 11 (`win32 x64`, 16 CPUs), Node.js `v24.12.0`
- **Databases**: Native WSL2 Ubuntu PostgreSQL 18.7 (`127.0.0.1:5432/tomato_live_test`) & Redis 8.0.5 (`127.0.0.1:6379/2`)
- **Transport**: Real localhost HTTP (`fetch` against Fastify `http://127.0.0.1:<ephemeral_port>`) except where explicitly noted.

## 1. Simulator Scenario A (`200 orders`, `100 moving riders`, `15s`)
Command: `npm run simulator -- --orders 200 --riders 100 --duration 15`
- **Total elapsed**: `15.57 s`
- **API requests**: `1781/1781` succeeded (`100.00%`)
- **Order throughput**: `12.85 orders/s`
- **Location throughput**: `24.41 pings/s` (`380` total)
- **Orders**: `total=200`, `delivered=200`, `unprocessed=0`
- **Assignments**: `confirmed=200`, `duplicates=0`, `expired_offers=0`
- **Peak queue depth**: `5`
- **Dispatch latency (`orders.ready_at` -> first `dispatch_offers.created_at`)**:
  - p50: `67.03 ms`
  - p95: `192.07 ms`
  - p99: `216.13 ms`
  - max: `229.51 ms`
- **Peak RSS memory**: `287.94 MB`
- **SQL Invariants**: `dup_pending=0`, `cap_violations=0`, `neg_counters=0`, `cap_leaks=0`, `reserved_mismatch=0`, `active_mismatch=0`, `dup_payments=0`

## 2. Simulator Scenario B + C (`300 orders / 120s`, `100 moving riders`, `100 SSE connections`)
Command: `npm run simulator -- --orders 300 --riders 100 --duration 120 --sse 100`
- **Total elapsed**: `120.28 s`
- **API requests**: `4413/4413` succeeded (`100.00%`)
- **Order throughput**: `2.49 orders/s`
- **Location throughput**: `19.22 pings/s` (`2312` total)
- **Orders**: `total=300`, `delivered=300`, `unprocessed=0`
- **Assignments**: `confirmed=300`, `duplicates=0`, `expired_offers=0`
- **Peak queue depth**: `1`
- **Dispatch latency (`orders.ready_at` -> first `dispatch_offers.created_at`)**:
  - p50: `64.44 ms`
  - p95: `158.32 ms`
  - p99: `199.47 ms`
  - max: `267.14 ms`
- **SSE tracking**: `connected=100/100`, `events=604`
  - *Note on simulator SSE latency metric*: In `scripts/simulator.ts`, status events (`PICKED_UP`, `DELIVERED`) also include `rider`, so comparing them to the rider's previous periodic ping time inflates the raw simulator delta (`p50=2364.11ms`, `p95=4682.17ms`, `p99=4940.65ms`). See Section 3 for the isolated location-ping -> SSE delivery latency measurement.
- **Peak RSS memory**: `319.82 MB`
- **SQL Invariants**: `dup_pending=0`, `cap_violations=0`, `neg_counters=0`, `cap_leaks=0`, `reserved_mismatch=0`, `active_mismatch=0`, `dup_payments=0`

## 3. Isolated SSE Benchmark (`scripts/bench-sse.ts`, Localhost HTTP)
- **Conditions**: 100 moving riders, 100 concurrent SSE connections, 100 location pings in 20-request batches.
- **Successful connections**: `100/100`
- **Received events**: `200` (`100` initial snapshots + `100` live location updates)
- **Failed pings**: `0`
- **True location-ping -> SSE event-delivery latency**:
  - p50: `19.42 ms`
  - p95: `60.19 ms`
  - p99: `62.60 ms`
- **Process RSS memory**: `133.96 MB`

## 4. Isolated Location Benchmark (`scripts/bench-location.ts`, `app.inject`)
- **Conditions**: 100 riders, 20 req/s batches, real Redis.
- **Successful / failed**: `100` / `0`
- **Ping latency**: p50 `10.73 ms`, p95 `100.98 ms`, p99 `101.08 ms`
- **Nearby search latency**: p50 `9.73 ms`, p95 `80.64 ms`
