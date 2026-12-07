variable "github_actions_oidc" {
  description = "Optional GitHub Actions OIDC IAM Role scoped to push and prune images in this deployment's ECR Public repositories."
  type = object({
    enabled              = bool
    create_oidc_provider = optional(bool, false)
    repository           = optional(string, "AutoOps-Platform/InfraPulse")
    allowed_branches     = optional(list(string), ["main"])
    allow_pull_requests  = optional(bool, false)
  })
  default = {
    enabled = false
  }
  nullable = false

  validation {
    condition = !var.github_actions_oidc.enabled || (
      can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_actions_oidc.repository)) &&
      length(var.github_actions_oidc.allowed_branches) > 0 &&
      alltrue([
        for branch in var.github_actions_oidc.allowed_branches :
        can(regex("^[A-Za-z0-9._/-]+$", branch)) && !can(regex("\\*", branch))
      ])
    )
    error_message = "When github_actions_oidc.enabled is true, supply repository as 'owner/repo' and at least one explicit branch name without wildcards."
  }
}

locals {
  github_oidc_enabled = var.github_actions_oidc.enabled
  github_oidc_url     = "https://token.actions.githubusercontent.com"

  github_oidc_subjects = local.github_oidc_enabled ? concat(
    [
      for branch in var.github_actions_oidc.allowed_branches :
      "repo:${var.github_actions_oidc.repository}:ref:refs/heads/${branch}"
    ],
    var.github_actions_oidc.allow_pull_requests ? [
      "repo:${var.github_actions_oidc.repository}:pull_request"
    ] : []
  ) : []

  github_oidc_provider_arn = local.github_oidc_enabled ? (
    var.github_actions_oidc.create_oidc_provider
    ? aws_iam_openid_connect_provider.github[0].arn
    : data.aws_iam_openid_connect_provider.github[0].arn
  ) : null
}

data "aws_iam_openid_connect_provider" "github" {
  count = local.github_oidc_enabled && !var.github_actions_oidc.create_oidc_provider ? 1 : 0
  url   = local.github_oidc_url
}

resource "aws_iam_openid_connect_provider" "github" {
  count = local.github_oidc_enabled && var.github_actions_oidc.create_oidc_provider ? 1 : 0

  url            = local.github_oidc_url
  client_id_list = ["sts.amazonaws.com"]
  # AWS IAM validates GitHub's root CA automatically, while Terraform still requires a non-empty thumbprint list.
  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}

resource "aws_iam_role" "github_actions_ecr" {
  count = local.github_oidc_enabled ? 1 : 0

  name                 = "${local.name_prefix}-github-actions-ecr"
  description          = "GitHub Actions OIDC role limited to pushing and pruning InfraPulse ECR Public application images."
  max_session_duration = 3600

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "GitHubActionsOidcTrust"
      Effect    = "Allow"
      Principal = { Federated = local.github_oidc_provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = local.github_oidc_subjects
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "github_actions_ecr_public" {
  count = local.github_oidc_enabled ? 1 : 0

  name = "${local.name_prefix}-github-actions-ecr-public"
  role = aws_iam_role.github_actions_ecr[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "EcrPublicAuthToken"
        Effect = "Allow"
        Action = [
          "ecr-public:GetAuthorizationToken",
          "sts:GetServiceBearerToken",
        ]
        Resource = "*"
      },
      {
        Sid    = "EcrPublicPushAndPruneOwnedRepos"
        Effect = "Allow"
        Action = [
          "ecr-public:BatchCheckLayerAvailability",
          "ecr-public:BatchDeleteImage",
          "ecr-public:CompleteLayerUpload",
          "ecr-public:DescribeImages",
          "ecr-public:DescribeRepositories",
          "ecr-public:InitiateLayerUpload",
          "ecr-public:PutImage",
          "ecr-public:UploadLayerPart",
        ]
        Resource = sort([
          for repo in aws_ecrpublic_repository.application : repo.arn
        ])
      },
    ]
  })
}

resource "aws_iam_role_policy" "github_actions_ecr_private_load_tester" {
  count = local.github_oidc_enabled && local.load_tester_enabled ? 1 : 0

  name = "${local.name_prefix}-github-actions-ecr-private-load-tester"
  role = aws_iam_role.github_actions_ecr[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "EcrPrivateAuthToken"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Sid    = "EcrPrivatePushLoadTesterRepo"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:CompleteLayerUpload",
          "ecr:DescribeImages",
          "ecr:DescribeRepositories",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart",
        ]
        Resource = aws_ecr_repository.load_tester[0].arn
      },
    ]
  })
}
