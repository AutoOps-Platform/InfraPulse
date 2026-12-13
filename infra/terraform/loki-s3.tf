resource "aws_s3_bucket" "loki" {
  count = local.loki_enabled ? 1 : 0

  bucket        = "infrapulse-${var.deployment_id}-loki-${var.aws_account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_ownership_controls" "loki" {
  count = local.loki_enabled ? 1 : 0

  bucket = aws_s3_bucket.loki[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "loki" {
  count = local.loki_enabled ? 1 : 0

  bucket                  = aws_s3_bucket.loki[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "loki" {
  count = local.loki_enabled ? 1 : 0

  bucket = aws_s3_bucket.loki[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_policy" "loki" {
  count = local.loki_enabled ? 1 : 0

  bucket = aws_s3_bucket.loki[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource = [
        aws_s3_bucket.loki[0].arn,
        "${aws_s3_bucket.loki[0].arn}/*",
      ]
      Condition = {
        Bool = {
          "aws:SecureTransport" = "false"
        }
      }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.loki]
}

resource "aws_s3_bucket_lifecycle_configuration" "loki" {
  count = local.loki_enabled ? 1 : 0

  bucket = aws_s3_bucket.loki[0].id

  rule {
    id     = "abort-incomplete-multipart-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  rule {
    id     = "loki-safety-net-expiration"
    status = "Enabled"

    filter {}

    expiration {
      days = max(30, ceil(var.loki.retention_hours / 24) + 7)
    }
  }
}
