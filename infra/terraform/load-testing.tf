variable "load_tester" {
  description = "Optional serverless Container Lambda Load Tester (k6 + Locust) backed by ECR Private and an ephemeral S3 bucket."
  type = object({
    enabled                 = bool
    image_digest            = optional(string)
    memory_size             = optional(number, 1024)
    ephemeral_storage_mb    = optional(number, 1024)
    timeout_seconds         = optional(number, 900)
    artifact_retention_days = optional(number, 14)
  })
  default = {
    enabled = false
  }
  nullable = false

  validation {
    condition = (
      (var.load_tester.image_digest == null || can(regex("^sha256:[a-f0-9]{64}$", var.load_tester.image_digest))) &&
      var.load_tester.memory_size >= 512 && var.load_tester.memory_size <= 3008 &&
      var.load_tester.ephemeral_storage_mb >= 512 && var.load_tester.ephemeral_storage_mb <= 2048 &&
      var.load_tester.timeout_seconds >= 60 && var.load_tester.timeout_seconds <= 900 &&
      var.load_tester.artifact_retention_days >= 1 && var.load_tester.artifact_retention_days <= 90
    )
    error_message = "load_tester requires image_digest (sha256:...) or null, memory_size 512-3008 MB, ephemeral_storage_mb 512-2048 MB, timeout_seconds 60-900, and artifact_retention_days 1-90."
  }
}

locals {
  load_tester_enabled        = var.load_tester.enabled
  load_tester_lambda_enabled = var.load_tester.enabled && var.load_tester.image_digest != null
  load_tester_function_name  = "${local.name_prefix}-load-tester"
  load_tester_runs_prefix    = "runs/"
}

resource "aws_ecr_repository" "load_tester" {
  count = local.load_tester_enabled ? 1 : 0

  name                 = "${local.name_prefix}-load-tester"
  image_tag_mutability = "MUTABLE"
  force_delete         = false

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "load_tester" {
  count = local.load_tester_enabled ? 1 : 0

  repository = aws_ecr_repository.load_tester[0].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep only the single latest load-tester container image to minimize ECR storage."
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 1
      }
      action = {
        type = "expire"
      }
    }]
  })
}

resource "aws_s3_bucket" "load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  bucket        = "infrapulse-${var.deployment_id}-load-tests-${var.aws_account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_ownership_controls" "load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  bucket = aws_s3_bucket.load_tests[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  bucket                  = aws_s3_bucket.load_tests[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  bucket = aws_s3_bucket.load_tests[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_policy" "load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  bucket = aws_s3_bucket.load_tests[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource = [
        aws_s3_bucket.load_tests[0].arn,
        "${aws_s3_bucket.load_tests[0].arn}/*",
      ]
      Condition = {
        Bool = {
          "aws:SecureTransport" = "false"
        }
      }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.load_tests]
}

resource "aws_s3_bucket_lifecycle_configuration" "load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  bucket = aws_s3_bucket.load_tests[0].id

  rule {
    id     = "expire-load-test-artifacts"
    status = "Enabled"

    filter {
      prefix = local.load_tester_runs_prefix
    }

    expiration {
      days = var.load_tester.artifact_retention_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_cloudwatch_log_group" "load_tester" {
  count = local.load_tester_enabled ? 1 : 0

  name              = "/aws/lambda/${local.load_tester_function_name}"
  retention_in_days = 14
}

resource "aws_iam_role" "load_tester_lambda" {
  count = local.load_tester_enabled ? 1 : 0

  name        = "${local.name_prefix}-load-tester-lambda"
  description = "Execution role for InfraPulse serverless Container Lambda load tester (k6 + Locust)."

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "LambdaAssumeRole"
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "load_tester_lambda" {
  count = local.load_tester_enabled ? 1 : 0

  name = "${local.name_prefix}-load-tester-lambda"
  role = aws_iam_role.load_tester_lambda[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "LambdaLogs"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = "${aws_cloudwatch_log_group.load_tester[0].arn}:*"
      },
      {
        Sid    = "LoadTestRunArtifacts"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:PutObject",
        ]
        Resource = "${aws_s3_bucket.load_tests[0].arn}/${local.load_tester_runs_prefix}*"
        Condition = {
          StringEquals = {
            "aws:ResourceAccount" = var.aws_account_id
          }
        }
      },
    ]
  })
}

resource "aws_lambda_function" "load_tester" {
  count = local.load_tester_lambda_enabled ? 1 : 0

  function_name = local.load_tester_function_name
  role          = aws_iam_role.load_tester_lambda[0].arn
  package_type  = "Image"
  image_uri     = "${aws_ecr_repository.load_tester[0].repository_url}@${var.load_tester.image_digest}"
  architectures = ["x86_64"]
  memory_size   = var.load_tester.memory_size
  timeout       = var.load_tester.timeout_seconds

  ephemeral_storage {
    size = var.load_tester.ephemeral_storage_mb
  }

  environment {
    variables = {
      LOAD_TEST_BUCKET = aws_s3_bucket.load_tests[0].id
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.load_tester,
    aws_iam_role_policy.load_tester_lambda,
  ]
}

resource "aws_iam_role_policy" "management_load_tests" {
  count = local.load_tester_enabled ? 1 : 0

  name = "${local.name_prefix}-management-load-tests"
  role = aws_iam_role.ecs_task["management"].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "LoadTestS3Artifacts"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
        ]
        Resource = "${aws_s3_bucket.load_tests[0].arn}/${local.load_tester_runs_prefix}*"
        Condition = {
          StringEquals = {
            "aws:ResourceAccount" = var.aws_account_id
          }
        }
      },
      {
        Sid      = "InvokeLoadTesterLambda"
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = "arn:aws:lambda:${var.aws_region}:${var.aws_account_id}:function:${local.load_tester_function_name}"
      },
    ]
  })
}
