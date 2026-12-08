# InfraPulse Windows VM Operational Runbook

Applies to Windows VMs onboarded via AWS SSM Agent (`3.3.5828.0`) and Grafana Alloy (`v1.22.0`), shipping `windows_*` metrics to Amazon Managed Prometheus (AMP) via SigV4 (`service="aps"`, `ap-southeast-1`) tagged with `server_id`, `managed_node_id`, `enrollment_id`, and `platform="windows"`.

## Windows CPU Utilization and Processor Queue Saturation

- **Domain:** `vm` | **OS:** `windows` | **Recommended Action:** `restart-approved-service`
- **Allowed Actions:** `restart-approved-service`, `refresh-metrics-collector-cache`
- **Signals:** `WindowsCPUHigh`, `windows_cpu_time_total`, `windows_cs_logical_processors`, `windows_system_processor_queue_length`, `windows_system_processes`, `windows_system_threads`
- **Prechecks:**
  - Query AMP `windows_cpu_usage_pct` (`windows_cpu_time_total{mode="idle"}`) and `windows_processor_queue_length` alongside `windows_cs_logical_processors`.
  - Confirm `windows_system_processor_queue_length > 2 * windows_cs_logical_processors` to verify real scheduling saturation.
  - Call `get_server_context` to identify workload groups and confirm no scheduled Windows Update or backup is running.
- **Procedures:**
  1. Query AMP (`windows_cpu_usage_pct` from `windows_cpu_time_total{mode="idle"}`) and `windows_processor_queue_length` (`windows_system_processor_queue_length`) alongside `windows_cs_logical_processors`.
  2. Sustained `windows_system_processor_queue_length > 2 * windows_cs_logical_processors` confirms CPU scheduling saturation rather than brief bursts.
  3. Inspect `windows_system_processes` and `windows_system_threads` plus `get_server_context` to identify impacted workload groups.
  4. Request administrator HITL approval before executing `restart-approved-service` on a Windows application service.
- **Postchecks:**
  - Confirm `windows_cpu_usage_pct` drops below 70% within 5 minutes of approved service restart.
  - Verify `windows_system_processor_queue_length` falls below `windows_cs_logical_processors`.
- **Rollback:** If CPU saturation returns immediately after service restart, drain connections from the Windows host and roll back recent service binaries or IIS app-pool configuration changes.

## Windows Memory Commit and Pagefile Pressure

- **Domain:** `vm` | **OS:** `windows` | **Recommended Action:** `restart-approved-service`
- **Allowed Actions:** `restart-approved-service`
- **Signals:** `WindowsMemoryHigh`, `windows_memory_available_bytes`, `windows_cs_physical_memory_bytes`, `windows_memory_committed_bytes`, `windows_memory_commit_limit`, `windows_memory_swap_page_operations_total`
- **Prechecks:**
  - Query AMP `windows_memory_usage_pct` (`windows_memory_available_bytes` / `windows_cs_physical_memory_bytes`) over 15 minutes.
  - Check commit ratio (`windows_memory_committed_bytes / windows_memory_commit_limit`) and hard paging rate (`rate(windows_memory_swap_page_operations_total[5m])`).
  - Verify `monitoring_health` and active Windows services via `get_server_context`.
- **Procedures:**
  1. Query AMP (`windows_memory_usage_pct` using `windows_memory_available_bytes` and `windows_cs_physical_memory_bytes`) over 15 minutes.
  2. Check commit ratio (`windows_memory_committed_bytes / windows_memory_commit_limit`) and hard paging spikes (`rate(windows_memory_swap_page_operations_total[5m])`).
  3. For MEDIUM pressure (>85% RAM used), generate RCA and request administrator HITL approval before restarting the leaking Windows service.
  4. For CRITICAL exhaustion (>95% RAM or commit limit reached), escalate immediately with read-only RCA; never auto-execute restarts.
- **Postchecks:**
  - Confirm `windows_memory_usage_pct` drops below 75% and hard pagefile swap rate stabilizes.
  - Verify commit ratio stays safely under 80% for 10 consecutive minutes.
- **Rollback:** If memory pressure persists after service restart, revert the latest application patch or increase VM memory/pagefile allocation during a maintenance window.

## Windows Logical Disk Space and Split I/O Triage

- **Domain:** `vm` | **OS:** `windows` | **Recommended Action:** `cleanup-temp-directory`
- **Allowed Actions:** `cleanup-temp-directory`, `rotate-noncritical-logs`
- **Signals:** `WindowsDiskLow`, `windows_logical_disk_free_bytes`, `windows_logical_disk_size_bytes`, `windows_logical_disk_read_bytes_total`, `windows_logical_disk_write_bytes_total`, `windows_logical_disk_split_ios_total`
- **Prechecks:**
  - Query AMP `windows_disk_usage_pct` (`windows_logical_disk_free_bytes` / `windows_logical_disk_size_bytes`; `HarddiskVolume.*` volumes are dropped by Alloy).
  - Inspect `windows_logical_disk_read_bytes_total`, `windows_logical_disk_write_bytes_total`, and `windows_logical_disk_split_ios_total` for log floods or fragmentation.
  - Confirm cleanup targets only Windows temp folders (`C:\Windows\Temp`, non-critical logs) and never system/database files.
- **Procedures:**
  1. Query AMP (`windows_disk_usage_pct` using `windows_logical_disk_free_bytes` and `windows_logical_disk_size_bytes`).
  2. Correlate with `windows_logical_disk_read_bytes_total`, `windows_logical_disk_write_bytes_total`, and `windows_logical_disk_split_ios_total` to detect disk fragmentation or log floods.
  3. For LOW severity temporary directory buildup, allowlisted `cleanup-temp-directory` or `rotate-noncritical-logs` may run.
  4. For system drive `C:` critical low space, escalate to administrator via HITL without deleting unknown files.
- **Postchecks:**
  - Verify free space on affected logical volume rises above 20% (`windows_disk_usage_pct < 80%`).
  - Confirm `InfraPulse-DockerState` and `InfraPulse-SslCerts` textfile tasks write cleanly without I/O errors.
- **Rollback:** Deleted temporary files cannot be restored; if disk growth resumes, disable verbose application tracing or extend the EBS/logical volume in Disk Management.

## Windows Host Down and Grafana Alloy / SSM Health

- **Domain:** `vm` | **OS:** `windows` | **Recommended Action:** `manual-review`
- **Allowed Actions:** `manual-review`
- **Signals:** `VMHostDown`, `HostDown`, `alloy_down`, `up`, `windows_system_system_up_time`, `windows_system_boot_time_timestamp`, `windows_time_computed_time_offset_seconds`
- **Prechecks:**
  - Verify `up{platform="windows",server_id="<id>"} == 0` in AMP and inspect `windows_time_computed_time_offset_seconds` for AWS SigV4 clock skew (>5 minutes).
  - Call `get_server_context` to inspect `managed_node_id`, `monitoring_health`, and `last_observed_sample_at`.
- **Procedures:**
  1. CRITICAL POLICY: Automated remediation is forbidden when `up{platform="windows"} == 0` or `alloy_down` triggers.
  2. Call `get_server_context` to inspect `managed_node_id`, `monitoring_health`, and `last_observed_sample_at`.
  3. Check `windows_time_computed_time_offset_seconds` if metrics stopped due to AWS SigV4 clock skew (>5 minutes rejects AMP remote_write).
  4. Operator verification via AWS SSM / RDP: check `Get-Service AmazonSSMAgent, Alloy` and Scheduled Tasks `InfraPulse-DockerState` / `InfraPulse-SslCerts`.
- **Postchecks:**
  - Confirm `up{platform="windows",server_id="<id>"} == 1` and `monitoring_health == "Fresh"`.
  - Verify Windows Time sync offset is under 5 seconds and Alloy remote_write resumes cleanly.
- **Rollback:** If the Windows VM remains unreachable after out-of-band console recovery, fail over workloads to a standby host and rebuild from the approved Windows AMI.
