variable "github_actions_oidc" {
  description = "Optional GitHub Actions OIDC IAM Role scoped to push and prune images in this deployment's ECR Public repositories."
  type = object({
    enabled              = bool
    create_oidc_provider = optional(bool, false)
    repository           = optional(string, "AutoOps-Platform/InfraPulse")
    repository_owner_id  = optional(string, null)
    repository_id        = optional(string, null)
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
      (
        (var.github_actions_oidc.repository_owner_id == null && var.github_actions_oidc.repository_id == null) ||
        (
          var.github_actions_oidc.repository_owner_id != null &&
          var.github_actions_oidc.repository_id != null &&
          can(regex("^[0-9]+$", var.github_actions_oidc.repository_owner_id)) &&
          can(regex("^[0-9]+$", var.github_actions_oidc.repository_id))
        )
      ) &&
      length(var.github_actions_oidc.allowed_branches) > 0 &&
      alltrue([
        for branch in var.github_actions_oidc.allowed_branches :
        can(regex("^[A-Za-z0-9._/-]+$", branch)) && !can(regex("\\*", branch))
      ])
    )
    error_message = "When github_actions_oidc.enabled is true, supply repository as 'owner/repo', optional numeric repository_owner_id + repository_id together, and at least one explicit branch name without wildcards."
  }
}

locals {
  github_oidc_enabled = var.github_actions_oidc.enabled
  github_oidc_url     = "https://token.actions.githubusercontent.com"

  github_oidc_repo_parts = split("/", var.github_actions_oidc.repository)
  github_oidc_repo_id_ref = (
    var.github_actions_oidc.repository_owner_id != null && var.github_actions_oidc.repository_id != null
    ? "${local.github_oidc_repo_parts[0]}@${var.github_actions_oidc.repository_owner_id}/${local.github_oidc_repo_parts[1]}@${var.github_actions_oidc.repository_id}"
    : null
  )
  github_oidc_repo_refs = compact([
    var.github_actions_oidc.repository,
    local.github_oidc_repo_id_ref,
  ])

  github_oidc_subjects = local.github_oidc_enabled ? distinct(flatten([
    for repo_ref in local.github_oidc_repo_refs : concat(
      [
        for branch in var.github_actions_oidc.allowed_branches :
        "repo:${repo_ref}:ref:refs/heads/${branch}"
      ],
      var.github_actions_oidc.allow_pull_requests ? [
        "repo:${repo_ref}:pull_request"
      ] : []
    )
  ])) : []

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
  description          = "GitHub Actions OIDC role scoped to push/prune InfraPulse ECR Public images and roll out owned ECS services."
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

resource "aws_iam_role_policy" "github_actions_ecs_deploy" {
  count = local.github_oidc_enabled ? 1 : 0

  name = "${local.name_prefix}-github-actions-ecs-deploy"
  role = aws_iam_role.github_actions_ecr[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "EcsDescribeOwnedCluster"
        Effect = "Allow"
        Action = [
          "ecs:DescribeClusters",
        ]
        Resource = "arn:aws:ecs:${var.aws_region}:${var.aws_account_id}:cluster/${local.name_prefix}-central"
      },
      {
        Sid    = "EcsDescribeAndUpdateOwnedServices"
        Effect = "Allow"
        Action = [
          "ecs:DescribeServices",
          "ecs:UpdateService",
        ]
        Resource = sort([
          for role in local.ecs_roles :
          "arn:aws:ecs:${var.aws_region}:${var.aws_account_id}:service/${local.name_prefix}-central/${role}"
        ])
      },
      {
        Sid    = "EcsTaskDefinitionRolloutInRegion"
        Effect = "Allow"
        Action = [
          "ecs:DescribeTaskDefinition",
          "ecs:RegisterTaskDefinition",
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:RequestedRegion" = var.aws_region
          }
        }
      },
      {
        Sid    = "EcsPassOwnedTaskAndExecutionRoles"
        Effect = "Allow"
        Action = [
          "iam:PassRole",
        ]
        Resource = sort(flatten([
          for role in local.ecs_roles : [
            "arn:aws:iam::${var.aws_account_id}:role/${local.name_prefix}-${role}-exec",
            "arn:aws:iam::${var.aws_account_id}:role/${local.name_prefix}-${role}-task",
          ]
        ]))
        Condition = {
          StringEquals = {
            "iam:PassedToService" = "ecs-tasks.amazonaws.com"
          }
        }
      },
    ]
  })
}
