locals {
  loki_enabled               = var.loki.enabled
  loki_internal_url          = "http://${aws_instance.central.private_ip}:3100"
  loki_bucket_name           = local.loki_enabled ? aws_s3_bucket.loki[0].id : ""
  loki_push_token_param_name = local.loki_enabled ? replace(var.loki.push_token_param_arn, "/^arn:aws:ssm:[^:]+:[^:]+:parameter/", "") : ""
  loki_config_yaml = local.loki_enabled ? join("\n", [
    "auth_enabled: false",
    "",
    "server:",
    "  http_listen_port: 3100",
    "  grpc_listen_port: 9095",
    "  log_level: warn",
    "",
    "common:",
    "  instance_addr: 127.0.0.1",
    "  path_prefix: /loki",
    "  replication_factor: 1",
    "  ring:",
    "    kvstore:",
    "      store: inmemory",
    "",
    "schema_config:",
    "  configs:",
    "    - from: 2026-01-01",
    "      store: tsdb",
    "      object_store: s3",
    "      schema: v13",
    "      index:",
    "        prefix: index_",
    "        period: 24h",
    "",
    "storage_config:",
    "  aws:",
    "    bucketnames: ${local.loki_bucket_name}",
    "    region: ${var.aws_region}",
    "    s3forcepathstyle: false",
    "  tsdb_shipper:",
    "    active_index_directory: /loki/tsdb-index",
    "    cache_location: /loki/tsdb-cache",
    "",
    "ingester:",
    "  wal:",
    "    enabled: true",
    "    dir: /loki/wal",
    "  chunk_idle_period: 5m",
    "  max_chunk_age: 30m",
    "  chunk_target_size: 1048576",
    "",
    "compactor:",
    "  working_directory: /loki/compactor",
    "  compaction_interval: 10m",
    "  retention_enabled: true",
    "  retention_delete_delay: 2h",
    "  delete_request_store: s3",
    "",
    "limits_config:",
    "  reject_old_samples: true",
    "  reject_old_samples_max_age: ${var.loki.retention_hours}h",
    "  retention_period: ${var.loki.retention_hours}h",
    "  ingestion_rate_mb: 4",
    "  ingestion_burst_size_mb: 8",
    "  max_line_size: 65536",
    "  max_streams_per_user: 5000",
    "  max_query_series: 500",
    "  allow_structured_metadata: true",
    "",
    "analytics:",
    "  reporting_enabled: false",
    "",
  ]) : ""

  loki_init_script = join("\n", [
    "#!/bin/sh",
    "set +x",
    "set -eu",
    "umask 077",
    ": \"$${LOKI_PUSH_TOKEN:?missing loki_push_token}\"",
    ": \"$${LOKI_CONFIG_B64:?missing loki_config}\"",
    "mkdir -p /loki/wal /loki/compactor /loki/tsdb-index /loki/tsdb-cache",
    "chown -R 10001:10001 /loki",
    "printf '%s' \"$LOKI_CONFIG_B64\" | base64 -d > /run/loki-cfg/loki-config.yaml",
    "chmod 0444 /run/loki-cfg/loki-config.yaml",
    "chown 10001:10001 /run/loki-cfg/loki-config.yaml",
    "cat > /run/loki-cfg/nginx.conf <<EOF",
    "worker_processes 1;",
    "pid /tmp/nginx.pid;",
    "error_log /dev/stderr warn;",
    "events { worker_connections 256; }",
    "http {",
    "  access_log /dev/stdout;",
    "  client_body_temp_path /tmp/client_body;",
    "  proxy_temp_path /tmp/proxy;",
    "  fastcgi_temp_path /tmp/fastcgi;",
    "  uwsgi_temp_path /tmp/uwsgi;",
    "  scgi_temp_path /tmp/scgi;",
    "  client_max_body_size 16m;",
    "  server {",
    "    listen 3101;",
    "    server_tokens off;",
    "    location = /loki/api/v1/push {",
    "      limit_except POST { deny all; }",
    "      if (\\$http_authorization != \"Bearer $LOKI_PUSH_TOKEN\") { return 401; }",
    "      proxy_pass http://loki:3100/loki/api/v1/push;",
    "      proxy_http_version 1.1;",
    "      proxy_set_header Host \\$host;",
    "      proxy_set_header Connection \"\";",
    "      proxy_connect_timeout 5s;",
    "      proxy_read_timeout 30s;",
    "    }",
    "    location / { return 403; }",
    "  }",
    "}",
    "EOF",
    "chmod 0400 /run/loki-cfg/nginx.conf",
    "chown 101:101 /run/loki-cfg/nginx.conf",
  ])
}

resource "aws_cloudwatch_log_group" "loki" {
  count = local.loki_enabled ? 1 : 0

  name              = "/ecs/${local.name_prefix}/loki"
  retention_in_days = 14
}

resource "aws_iam_role" "loki_task" {
  count = local.loki_enabled ? 1 : 0

  name               = "${local.name_prefix}-loki-task"
  assume_role_policy = local.ecs_task_trust
}

resource "aws_iam_role_policy" "loki_s3" {
  count = local.loki_enabled ? 1 : 0

  name = "${local.name_prefix}-loki-s3"
  role = aws_iam_role.loki_task[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "LokiBucketList"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.loki[0].arn
        Condition = {
          StringEquals = {
            "aws:ResourceAccount" = var.aws_account_id
          }
        }
      },
      {
        Sid      = "LokiBucketObjects"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.loki[0].arn}/*"
        Condition = {
          StringEquals = {
            "aws:ResourceAccount" = var.aws_account_id
          }
        }
      },
    ]
  })
}

resource "aws_iam_role" "loki_execution" {
  count = local.loki_enabled ? 1 : 0

  name               = "${local.name_prefix}-loki-exec"
  assume_role_policy = local.ecs_task_trust
}

resource "aws_iam_role_policy" "loki_execution" {
  count = local.loki_enabled ? 1 : 0

  name = "${local.name_prefix}-loki-exec"
  role = aws_iam_role.loki_execution[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Effect   = "Allow"
          Action   = "ssm:GetParameters"
          Resource = [var.loki.push_token_param_arn]
        },
        {
          Effect   = "Allow"
          Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
          Resource = "${aws_cloudwatch_log_group.loki[0].arn}:log-stream:*"
        },
      ],
      [for key in lookup(var.ecs_kms_key_arns, "loki", null)[*] : {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = key
        Condition = {
          StringEquals = {
            "kms:ViaService"                      = "ssm.${var.aws_region}.amazonaws.com"
            "kms:EncryptionContext:PARAMETER_ARN" = [var.loki.push_token_param_arn]
          }
        }
      }],
    )
  })
}

resource "aws_ecs_task_definition" "loki" {
  count = local.loki_enabled ? 1 : 0

  family                   = "${local.name_prefix}-loki"
  network_mode             = "bridge"
  requires_compatibilities = ["EC2"]
  cpu                      = "384"
  task_role_arn            = aws_iam_role.loki_task[0].arn
  execution_role_arn       = aws_iam_role.loki_execution[0].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  volume {
    name = "loki-cfg"
    docker_volume_configuration {
      scope  = "task"
      driver = "local"
    }
  }

  volume {
    name = "loki-data"
    docker_volume_configuration {
      scope  = "task"
      driver = "local"
    }
  }

  container_definitions = jsonencode([
    {
      name                   = "loki-init"
      image                  = var.loki.gateway_image
      user                   = "0:0"
      essential              = false
      memory                 = 32
      readonlyRootFilesystem = true
      entryPoint             = ["/bin/sh", "-c"]
      command                = [local.loki_init_script]
      environment = [
        { name = "LOKI_CONFIG_B64", value = base64encode(local.loki_config_yaml) },
      ]
      secrets = [
        { name = "LOKI_PUSH_TOKEN", valueFrom = var.loki.push_token_param_arn },
      ]
      mountPoints = [
        { sourceVolume = "loki-cfg", containerPath = "/run/loki-cfg", readOnly = false },
        { sourceVolume = "loki-data", containerPath = "/loki", readOnly = false },
      ]
      linuxParameters       = { capabilities = { drop = ["ALL"], add = ["CHOWN", "FOWNER"] } }
      dockerSecurityOptions = ["no-new-privileges"]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.loki[0].name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "loki-init"
        }
      }
    },
    {
      name                   = "loki"
      image                  = var.loki.loki_image
      user                   = "10001:10001"
      essential              = true
      memory                 = 448
      readonlyRootFilesystem = true
      command                = ["-config.file=/run/loki-cfg/loki-config.yaml", "-target=all"]
      environment = [
        { name = "AWS_REGION", value = var.aws_region },
      ]
      dependsOn    = [{ containerName = "loki-init", condition = "SUCCESS" }]
      portMappings = [{ containerPort = 3100, hostPort = 3100, protocol = "tcp" }]
      mountPoints = [
        { sourceVolume = "loki-cfg", containerPath = "/run/loki-cfg", readOnly = true },
        { sourceVolume = "loki-data", containerPath = "/loki", readOnly = false },
      ]
      linuxParameters = {
        capabilities = { drop = ["ALL"] }
        tmpfs        = [{ containerPath = "/tmp", size = 32, mountOptions = ["rw", "noexec", "nosuid", "nodev"] }]
      }
      dockerSecurityOptions = ["no-new-privileges"]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.loki[0].name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "loki"
        }
      }
    },
    {
      name                   = "loki-gateway"
      image                  = var.loki.gateway_image
      user                   = "101:101"
      essential              = true
      memory                 = 64
      readonlyRootFilesystem = true
      command                = ["nginx", "-c", "/run/loki-cfg/nginx.conf", "-g", "daemon off;"]
      links                  = ["loki"]
      dependsOn = [
        { containerName = "loki-init", condition = "SUCCESS" },
        { containerName = "loki", condition = "START" },
      ]
      portMappings = [{ containerPort = 3101, hostPort = 3101, protocol = "tcp" }]
      mountPoints = [
        { sourceVolume = "loki-cfg", containerPath = "/run/loki-cfg", readOnly = true },
      ]
      healthCheck = {
        command     = ["CMD", "wget", "-q", "--spider", "http://loki:3100/ready"]
        interval    = 30
        timeout     = 5
        retries     = 5
        startPeriod = 45
      }
      linuxParameters = {
        capabilities = { drop = ["ALL"] }
        tmpfs        = [{ containerPath = "/tmp", size = 32, mountOptions = ["rw", "noexec", "nosuid", "nodev"] }]
      }
      dockerSecurityOptions = ["no-new-privileges"]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.loki[0].name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "loki-gateway"
        }
      }
    },
  ])

  depends_on = [
    aws_iam_role_policy.loki_s3,
    aws_iam_role_policy.loki_execution,
    aws_s3_bucket_policy.loki,
  ]
}

resource "aws_ecs_service" "loki" {
  count = local.loki_enabled ? 1 : 0

  name                               = "loki"
  cluster                            = aws_ecs_cluster.central.arn
  task_definition                    = aws_ecs_task_definition.loki[0].arn
  launch_type                        = "EC2"
  desired_count                      = var.ecs_start_services ? 1 : 0
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  depends_on = [
    aws_iam_role_policy.loki_s3,
    aws_iam_role_policy.loki_execution,
  ]
}
