locals {
  aiops_enabled                     = var.aiops.enabled
  aiops_runtime_settings_param_name = "/infrapulse/${var.deployment_id}/aiops/runtime-settings"
  aiops_runtime_settings_param_arn  = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.aiops_runtime_settings_param_name}"
  aiops_telegram_chat_id_param_name = local.aiops_enabled ? replace(var.aiops.telegram_chat_id_param_arn, "/^arn:aws:ssm:[^:]+:[^:]+:parameter/", "") : ""
  ecs_roles                         = toset(concat(["management", "grafana"], local.aiops_enabled ? ["aiops"] : []))
  ecs_task_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = var.aws_account_id }
        ArnLike      = { "aws:SourceArn" = "arn:aws:ecs:${var.aws_region}:${var.aws_account_id}:*" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "central_ecs" {
  name = "${local.name_prefix}-ecs-agent"
  role = aws_iam_role.central.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "ecs:RegisterContainerInstance", "ecs:DeregisterContainerInstance",
        "ecs:DiscoverPollEndpoint", "ecs:Poll", "ecs:StartTelemetrySession",
        "ecs:SubmitAttachmentStateChanges", "ecs:SubmitContainerStateChange",
        "ecs:SubmitTaskStateChange", "ecs:UpdateContainerInstancesState",
      ]
      Resource  = "*"
      Condition = local.regional_condition
    }]
  })
}

resource "aws_iam_role" "ecs_task" {
  for_each = local.ecs_roles

  name               = "${local.name_prefix}-${each.key}-task"
  assume_role_policy = local.ecs_task_trust
}

resource "aws_cloudwatch_log_group" "ecs" {
  for_each = local.ecs_roles

  name              = "/ecs/${local.name_prefix}/${each.key}"
  retention_in_days = 14
}

resource "aws_iam_role" "ecs_execution" {
  for_each = local.ecs_roles

  name               = "${local.name_prefix}-${each.key}-exec"
  assume_role_policy = local.ecs_task_trust
}

locals {
  aiops_secret_map = local.aiops_enabled ? {
    for k, v in {
      WEBHOOK_SECRET         = var.aiops.webhook_secret_parameter_arn
      INTERNAL_API_KEY       = var.aiops.internal_api_key_param_arn
      DEEPSEEK_API_KEY       = var.aiops.deepseek_api_key_param_arn
      GEMINI_API_KEY         = var.aiops.gemini_api_key_param_arn
      TELEGRAM_BOT_TOKEN     = var.aiops.telegram_bot_token_param_arn
      TELEGRAM_ADMIN_CHAT_ID = var.aiops.telegram_chat_id_param_arn
    } : k => v if v != null && trimspace(v) != ""
  } : {}
  ecs_role_parameter_arns = {
    for role in local.ecs_roles : role => (
      role == "aiops" ? values(local.aiops_secret_map) : concat(
        values(var.ecs_parameter_arns[role]),
        role == "management" && local.aiops_enabled ? [var.aiops.internal_api_key_param_arn] : [],
        role == "grafana" && local.grafana_tunnel_enabled ? [var.grafana_tunnel.token_parameter_arn] : [],
        role == "grafana" && local.aiops_enabled ? [var.aiops.webhook_secret_parameter_arn] : [],
      )
    )
  }
  ecs_parameter_access = {
    for role in local.ecs_roles : role => concat([
      {
        Effect   = "Allow"
        Action   = "ssm:GetParameters"
        Resource = local.ecs_role_parameter_arns[role]
      },
      ], [for key in lookup(var.ecs_kms_key_arns, role, null)[*] : {
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = key
        Condition = {
          StringEquals = {
            "kms:ViaService"                      = "ssm.${var.aws_region}.amazonaws.com"
            "kms:EncryptionContext:PARAMETER_ARN" = local.ecs_role_parameter_arns[role]
          }
        }
    }])
  }
}

resource "aws_iam_role_policy" "ecs_execution" {
  for_each = local.ecs_roles

  name = "${local.name_prefix}-${each.key}-exec"
  role = aws_iam_role.ecs_execution[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(local.ecs_parameter_access[each.key], [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.ecs[each.key].arn}:log-stream:*"
    }])
  })
}

resource "aws_iam_role_policy" "aiops_runtime_settings" {
  count = local.aiops_enabled ? 1 : 0

  name = "${local.name_prefix}-aiops-runtime-settings"
  role = aws_iam_role.ecs_task["aiops"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "AiopsReadRuntimeSettingsSsm"
      Effect = "Allow"
      Action = ["ssm:GetParameter"]
      Resource = [
        var.aiops.telegram_chat_id_param_arn,
        local.aiops_runtime_settings_param_arn,
      ]
      Condition = local.regional_condition
    }]
  })
}
