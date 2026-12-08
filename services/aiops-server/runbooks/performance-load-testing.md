# InfraPulse Performance and Load Testing Correlation Runbook

Applies to diagnosing CPU, RAM, network, and container saturation spikes during planned performance/stress testing (k6, Locust, JMeter, Artillery) versus genuine production incidents.

## Correlating k6 and Locust Load Test Spikes vs Real Production Incidents

- **Domain:** `vm` | **OS:** `any` | **Recommended Action:** `collect-container-diagnostics`
- **Allowed Actions:** `collect-container-diagnostics`, `refresh-metrics-collector-cache`, `restart-approved-service`
- **Signals:** `LoadTestSpike`, `PerformanceDegradation`, `k6`, `locust`, `LinuxCPUHigh`, `LinuxMemoryHigh`, `ContainerCPUThrottled`, `ContainerHighCPU`, `linux_cpu_usage_pct`, `linux_network_traffic_rate`, `container_cpu_throttled_pct`
- **Prechecks:**
  - Check whether the affected `server_id` belongs to a `staging`, `lab`, or `perf-test` environment via `get_server_context` (`environment`, `groups`, `metadata`).
  - Query `query_fleet_analytics` (`top_cpu_vms`, `top_ram_vms`, `top_container_restarts`) over `1h` to compare traffic ramp shape (step-function synthetic load vs organic drift).
  - Verify whether `linux_network_traffic_rate` and `linux_cpu_usage_pct` ramped simultaneously at an exact minute boundary (classic k6/Locust virtual-user stage ramp).
- **Procedures:**
  1. Confirm with operators or change-window metadata whether an active k6 / Locust benchmark is targeting the host before proposing disruptive restarts.
  2. During an authorized load test, switch to **observe-and-collect** mode: capture `collect-container-diagnostics`, track `container_cpu_throttled_pct`, `container_memory_working_set_pct`, and `node_pressure_cpu_waiting_seconds_total` to identify the true bottleneck (CPU CFS quota, DB pool, or memory leak).
  3. Distinguish **expected load saturation** (CPU/network rises linearly with RPS and recovers cleanly when VU ramp stops) from a **real incident / leak** (memory keeps climbing after load stops, `ContainerOOMKilled` fires, or errors persist post-test).
  4. If load testing accidentally targets a production node or triggers `ContainerOOMKilled`, escalate immediately as CRITICAL so operators abort the load generator first before restarting target services.
- **Postchecks:**
  - After the load test finishes, verify CPU drops back to historical `baseline_mean` within 5 minutes and memory working set releases allocated buffers cleanly.
  - Confirm `increase(infrapulse_container_restarts_total[15m]) == 0` and Grafana Alloy telemetry freshness (`monitoring_health == "Fresh"`).
- **Rollback:** Abort the active k6/Locust test runner immediately if production SLOs degrade, then allow connection pools to drain before proposing any HITL service restart.
