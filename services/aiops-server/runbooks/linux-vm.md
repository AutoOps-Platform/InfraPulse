# InfraPulse Linux VM Operational Runbook

Applies to Linux VMs onboarded via AWS SSM Agent (`3.3.5828.0`) and Grafana Alloy (`v1.22.0`), pushing metrics via AWS SigV4 (`service="aps"`, `ap-southeast-1`) to Amazon Managed Prometheus (AMP). Always filter metrics by `server_id`, `managed_node_id`, `enrollment_id`, and `platform="linux"` (never legacy `host` or `instance` labels).

## Linux CPU Saturation and PSI Pressure Triage

- **Domain:** `vm` | **OS:** `linux` | **Recommended Action:** `restart-approved-service`
- **Allowed Actions:** `restart-approved-service`, `refresh-metrics-collector-cache`
- **Signals:** `LinuxCPUHigh`, `node_cpu_seconds_total`, `node_load1`, `node_load5`, `node_load15`, `node_pressure_cpu_waiting_seconds_total`, `node_procs_running`, `node_procs_blocked`
- **Prechecks:**
  - Query AMP `linux_cpu_usage_pct` (`100 - avg by (server_id) (rate(node_cpu_seconds_total{mode="idle",server_id="<id>"}[5m])) * 100`), `node_load1`, and `node_pressure_cpu_waiting_seconds_total`.
  - Call `get_server_context` to inspect `managed_node_id`, `monitoring_health`, server groups, and `last_observed_sample_at`.
  - Distinguish legitimate traffic spikes (`node_network_receive_bytes_total`, `node_sockstat_TCP_inuse`) from runaway worker threads (`node_procs_running`, `node_context_switches_total`).
- **Procedures:**
  1. Query AMP (`linux_cpu_usage_pct`) and check `node_load1`, `node_load5`, and `node_pressure_cpu_waiting_seconds_total` over the last 15 minutes.
  2. Call `get_server_context` to verify workload role and active services on the host.
  3. Distinguish legitimate traffic surges or load tests from runaway worker threads or infinite retry loops.
  4. For MEDIUM severity (>85% sustained CPU), request administrator HITL approval before executing `restart-approved-service`.
- **Postchecks:**
  - Confirm CPU utilization drops below 70% within 5 minutes of remediation.
  - Verify `node_pressure_cpu_waiting_seconds_total` rate and `node_load1` stabilize within normal bounds.
- **Rollback:** If restarting the target service fails to reduce CPU or causes request errors, shift traffic away from the VM and revert the most recent service release.

## Linux Memory and Swap Pressure Triage

- **Domain:** `vm` | **OS:** `linux` | **Recommended Action:** `restart-approved-service`
- **Allowed Actions:** `restart-approved-service`, `collect-container-diagnostics`
- **Signals:** `LinuxMemoryHigh`, `LinuxMemoryCritical`, `node_memory_MemAvailable_bytes`, `node_memory_MemTotal_bytes`, `node_memory_SwapFree_bytes`, `node_memory_SwapTotal_bytes`, `node_pressure_memory_waiting_seconds_total`
- **Prechecks:**
  - Query AMP `linux_memory_usage_pct` (`(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100`) and `linux_swap_usage_pct` over 15 minutes.
  - Inspect `node_pressure_memory_waiting_seconds_total` (PSI memory stall) and `node_memory_Slab_bytes` / `node_memory_SReclaimable_bytes` to separate kernel page cache from process RSS exhaustion.
  - Check whether downstream container OOM alerts fired on the same `server_id`.
- **Procedures:**
  1. Query AMP (`linux_memory_usage_pct`: `(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100`) and `linux_swap_usage_pct` over the last 15 minutes.
  2. Inspect `node_pressure_memory_waiting_seconds_total` (PSI memory stall) and `node_memory_Slab_bytes` / `node_memory_SReclaimable_bytes` to detect kernel cache vs process RSS exhaustion.
  3. For MEDIUM severity (85%-95% RAM), do NOT auto-restart; propose `restart-approved-service` via Telegram HITL with graceful connection-drain impact.
  4. For CRITICAL severity (>95% RAM or OOM), autonomous execution is STRICTLY FORBIDDEN: perform read-only RCA and escalate immediately to the administrator.
- **Postchecks:**
  - Confirm Linux memory utilization drops below 75% and `linux_swap_usage_pct` stops rising within 5 minutes.
  - Verify zero kernel OOM kills or cascading container exits occur after service recovery.
- **Rollback:** If memory usage climbs back above 85% immediately after restart, roll back the recent application deployment or vertically resize VM RAM before resuming full traffic.

## Linux Filesystem Disk Space and I/O Triage

- **Domain:** `vm` | **OS:** `linux` | **Recommended Action:** `cleanup-temp-directory`
- **Allowed Actions:** `cleanup-temp-directory`, `rotate-noncritical-logs`
- **Signals:** `LinuxDiskLow`, `node_filesystem_avail_bytes`, `node_filesystem_size_bytes`, `node_disk_io_time_seconds_total`, `node_pressure_io_waiting_seconds_total`, `temp_cleanup`, `log_rotate`
- **Prechecks:**
  - Query AMP `linux_disk_usage_pct` using `node_filesystem_avail_bytes` and `node_filesystem_size_bytes` (virtual filesystems and `/(dev|proc|run|sys|snap|boot)` are filtered out by Grafana Alloy).
  - Check I/O contention via `node_disk_read_bytes_total`, `node_disk_written_bytes_total`, `node_disk_io_time_seconds_total`, and `node_pressure_io_waiting_seconds_total`.
  - Confirm cleanup targets only `/tmp` or non-critical rotated logs and never persistent data or Alloy spool files.
- **Procedures:**
  1. Query AMP (`linux_disk_usage_pct` using `node_filesystem_avail_bytes` and `node_filesystem_size_bytes`).
  2. Check I/O contention via `node_disk_read_bytes_total`, `node_disk_written_bytes_total`, `node_disk_io_time_seconds_total`, and `node_pressure_io_waiting_seconds_total`.
  3. For LOW severity growth confined to `/tmp` or non-critical log directories, allowlisted actions `cleanup-temp-directory` or `rotate-noncritical-logs` are permitted.
  4. For root volume or persistent data mount exhaustion (<10% free or `DiskFull`), escalate immediately without deleting application data.
- **Postchecks:**
  - Verify filesystem free space rises above 20% (`linux_disk_usage_pct < 80%`) on the affected mount.
  - Confirm `node_pressure_io_waiting_seconds_total` returns to baseline and Grafana Alloy continues shipping samples.
- **Rollback:** Temp/log cleanup is non-reversible for deleted scratch files; if disk fills again rapidly, pause verbose debug logging or expand the underlying block volume.

## Linux Host Down and Grafana Alloy / SSM Unreachable

- **Domain:** `vm` | **OS:** `linux` | **Recommended Action:** `manual-review`
- **Allowed Actions:** `manual-review`
- **Signals:** `VMHostDown`, `HostDown`, `alloy_down`, `up`, `node_boot_time_seconds`, `node_time_seconds`
- **Prechecks:**
  - Verify `up{platform="linux",server_id="<id>"} == 0` in AMP and inspect `node_boot_time_seconds`.
  - Call `get_server_context` to verify `managed_node_id`, `monitoring_health`, and `last_observed_sample_at` from `management-backend`.
  - Confirm whether outbound HTTPS (TCP 443) to AWS SSM and AMP (`ap-southeast-1`) is reachable.
- **Procedures:**
  1. CRITICAL POLICY: Automated remediation is strictly forbidden when `up{platform="linux"} == 0` or `alloy_down` fires.
  2. Call `get_server_context` to verify `managed_node_id`, `monitoring_health`, and `last_observed_sample_at` from `management-backend`.
  3. Check whether the host recently rebooted (`node_boot_time_seconds`) or lost outbound HTTPS (TCP 443) to AWS SSM / AMP (`ap-southeast-1`).
  4. Operator verification via AWS Systems Manager Session Manager: inspect `systemctl status amazon-ssm-agent alloy` and `/var/lib/infrapulse-agent/textfile/` permissions.
- **Postchecks:**
  - Confirm `up{server_id="<id>"} == 1` in AMP and `monitoring_health == "Fresh"` in management-backend.
  - Verify both `amazon-ssm-agent` and `alloy` services are `active (running)`.
- **Rollback:** If the host cannot recover via SSM or console reboot, fail over workloads to standby VMs and re-provision from the golden image.
