# InfraPulse Smart Alert Correlation and Root-Cause Cascade Runbook

Applies to multi-alert cascades correlated by `AlertCorrelator` on the same `server_id` within the sliding correlation window (`120s`). Eliminates alert storms by executing one unified root-cause analysis (RCA) when host-level resource exhaustion triggers downstream Docker container failures.

## VM Memory Exhaustion Cascading into Container OOMKilled and Restart Loops

- **Domain:** `vm` | **OS:** `any` | **Recommended Action:** `restart-approved-service`
- **Allowed Actions:** `collect-container-diagnostics`, `restart-approved-service`, `restart-approved-container`
- **Signals:** `SmartAlertCascade`, `LinuxMemoryHigh`, `LinuxMemoryCritical`, `WindowsMemoryHigh`, `ContainerOOMKilled`, `ContainerStopped`, `ContainerRestartLoop`, `ContainerUnhealthy`, `node_memory_MemAvailable_bytes`, `infrapulse_container_oom_killed`, `infrapulse_container_restarts_total`
- **Prechecks:**
  - Verify correlated root alert (`LinuxMemoryHigh` / `LinuxMemoryCritical` / `WindowsMemoryHigh`) vs downstream container symptoms (`ContainerOOMKilled`, `ContainerStopped`, `ContainerRestartLoop`) in `correlation_group.causal_chain`.
  - Query AMP host memory (`linux_memory_usage_pct` or `windows_memory_usage_pct`), swap pressure (`linux_swap_usage_pct`), and PSI memory stall (`node_pressure_memory_waiting_seconds_total`) for the affected `server_id`.
  - Inspect per-container memory working set (`container_memory_working_set_pct`) and exit code `137` (`infrapulse_container_exit_code`) to distinguish a single leaking container from host-wide RAM exhaustion.
- **Procedures:**
  1. Treat the VM host memory alert as the primary root cause; do NOT analyze or restart each downstream container symptom in isolation.
  2. CRITICAL CASCADE POLICY: When host RAM pressure cascades into `ContainerOOMKilled` or `ContainerStopped`, combined severity escalates to `CRITICAL` and autonomous restarts are strictly forbidden.
  3. Run read-only diagnostics (`collect-container-diagnostics` and `get_server_context`) to identify top RSS consumers, Docker memory limits (`container_spec_memory_limit_bytes`), and recent deployment changes.
  4. Consolidate all suppressed container symptoms into a single Telegram RCA escalation card for administrator review before adjusting container limits, shedding load, or restarting services.
- **Postchecks:**
  - Confirm host available memory stabilizes above 20% free (`linux_memory_usage_pct < 80%`) for 10 consecutive minutes.
  - Verify all affected containers report `infrapulse_container_running == 1`, `infrapulse_container_health_code == 1`, and zero new OOM events (`increase(infrapulse_container_oom_killed[15m]) == 0`).
- **Rollback:** If restarting the primary leaking service/container does not relieve host memory pressure within 5 minutes, revert the latest container image tag or scale down non-critical worker replicas via administrator approval.

## Host Outage or Disk Exhaustion Cascading into Multi-Container Failures

- **Domain:** `vm` | **OS:** `any` | **Recommended Action:** `manual-review`
- **Allowed Actions:** `cleanup-temp-directory`, `rotate-noncritical-logs`, `collect-container-diagnostics`
- **Signals:** `VMHostDown`, `HostDown`, `LinuxDiskLow`, `WindowsDiskLow`, `ContainerStopped`, `ContainerUnhealthy`, `ContainerRestartLoop`, `up`, `node_filesystem_avail_bytes`
- **Prechecks:**
  - Confirm whether `up{server_id="<id>"} == 0` (Tier 0 Host Down) or `linux_disk_usage_pct > 90%` (Tier 1 Disk Exhaustion) fired before downstream container alerts.
  - Call `get_server_context` to verify `managed_node_id`, `monitoring_health`, and `last_observed_sample_at`.
  - Check whether Docker overlay2 `/var/lib/docker` or container log files saturated the root filesystem.
- **Procedures:**
  1. For `VMHostDown` cascades, suppress all downstream container alerts and escalate a single CRITICAL host-outage RCA; verify AWS SSM connectivity, host power state, and outbound HTTPS (TCP 443) to AMP.
  2. For `LinuxDiskLow` / `WindowsDiskLow` cascades where containers fail writes or stop, clear safe temporary directories (`cleanup-temp-directory`) or rotate non-critical logs (`rotate-noncritical-logs`) only if policy permits; otherwise request HITL approval.
  3. Avoid blind container restarts while root disk remains at 100% capacity, as containers will immediately crash again on startup.
- **Postchecks:**
  - Verify `up{server_id="<id>"} == 1` and `monitoring_health == "Fresh"` in management-backend.
  - Confirm filesystem usage drops below 80% and downstream containers transition back to `running` and `healthy`.
- **Rollback:** If host recovery requires instance replacement or EBS volume expansion, cordon workload traffic to healthy peer nodes before re-enabling the host.
