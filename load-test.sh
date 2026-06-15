#!/bin/bash

# Load environment variables if .env exists
if [ -f .env ]; then
  # Load env vars while ignoring comments
  export $(grep -v '^#' .env | xargs)
fi

PORT=${API_PORT:-8080}
API_URL="http://localhost:${PORT}/api/data"
METRICS_URL="http://localhost:${PORT}/metrics/bulkheads"

echo "=========================================================="
echo " Starting Resilience Load Test on port ${PORT}"
echo "=========================================================="

# Cleanup background processes on exit
cleanup() {
  echo "Stopping load test background processes..."
  kill $(jobs -p) 2>/dev/null
  exit
}
trap cleanup EXIT

# 1. Flood Free Tier with high volume of requests to trigger rate limiting (100 req/min)
echo "Launching background flood on FREE tier (Goal: Saturated/Rate-limited)..."
flood_free() {
  for i in {1..200}; do
    # Use curl to request free tier, reporting status and time
    start_time=$(date +%s%N)
    res=$(curl -s -w "%{http_code}" -H "X-Tenant-Tier: free" "$API_URL" -o /dev/null)
    end_time=$(date +%s%N)
    
    # Calculate latency in ms (approximate in bash)
    elapsed=$(( (end_time - start_time) / 1000000 ))
    echo "  [FREE] Req $i -> Status: $res (${elapsed}ms)"
    
    # Very short sleep to allow process multiplexing without local port exhaustion
    sleep 0.02
  done
}
flood_free &
FREE_PID=$!

# 2. Generate a low, steady volume of requests to PRO tier (Limit: 1000/min)
echo "Launching steady requests on PRO tier (Goal: Healthy & Low Latency)..."
test_pro() {
  for i in {1..15}; do
    start_time=$(date +%s%N)
    res=$(curl -s -w "%{http_code}" -H "X-Tenant-Tier: pro" "$API_URL" -o /dev/null)
    end_time=$(date +%s%N)
    elapsed=$(( (end_time - start_time) / 1000000 ))
    echo "  [PRO] Req $i -> Status: $res (${elapsed}ms)"
    sleep 0.4
  done
}
test_pro &
PRO_PID=$!

# 3. Generate a low, steady volume of requests to ENTERPRISE tier (Unlimited)
echo "Launching steady requests on ENTERPRISE tier (Goal: Healthy & Low Latency)..."
test_enterprise() {
  for i in {1..15}; do
    start_time=$(date +%s%N)
    res=$(curl -s -w "%{http_code}" -H "X-Tenant-Tier: enterprise" "$API_URL" -o /dev/null)
    end_time=$(date +%s%N)
    elapsed=$(( (end_time - start_time) / 1000000 ))
    echo "  [ENTERPRISE] Req $i -> Status: $res (${elapsed}ms)"
    sleep 0.4
  done
}
test_enterprise &
ENT_PID=$!

# Let load run for a moment, then print bulkhead metrics
sleep 2
echo ""
echo "=========================================================="
echo " Bulkhead Metrics During Active Load:"
echo "=========================================================="
# Try to format the JSON nicely if python or json_pp is available
curl -s "$METRICS_URL" | python3 -m json.tool 2>/dev/null || curl -s "$METRICS_URL" | json_pp 2>/dev/null || curl -s "$METRICS_URL"
echo ""
echo "=========================================================="

# Wait for all background requests to complete
wait $FREE_PID 2>/dev/null
wait $PRO_PID 2>/dev/null
wait $ENT_PID 2>/dev/null

echo "=========================================================="
echo " Load Test Completed Successfully"
echo "=========================================================="
